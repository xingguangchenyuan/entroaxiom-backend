import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { FastifyInstance } from "fastify";

// 端口避开其它集成测试文件（5588–5603 / 5598 / 5599）
const PG_PORT = 5611;
const HTTP_PORT = 5610;
const ORIGIN = "http://127.0.0.1:8000";

let pglite: PGlite;
let socketServer: PGLiteSocketServer;
let app: FastifyInstance;
let workDir: string;

const MEMBER_EMAIL = "member.one@example.com";
const MEMBER_PASSWORD = "Reader-Pass-2026";

function envelope(response: { body: string }): any {
  return JSON.parse(response.body);
}

function rawSetCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  return Array.isArray(raw) ? raw.join("\n") : String(raw ?? "");
}

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  return rawSetCookie(response).split(";")[0] ?? "";
}

before(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "entroaxiom-members-it-"));
  pglite = await PGlite.create();
  socketServer = new PGLiteSocketServer({ db: pglite, port: PG_PORT, host: "127.0.0.1" });
  await socketServer.start();

  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  process.env.PUBLIC_ORIGIN = ORIGIN;
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
  process.env.IP_HASH_SECRET = "test-ip-secret-0123456789";
  process.env.UPLOAD_ROOT = path.join(workDir, "uploads");
  process.env.IMPORT_ROOT = path.join(workDir, "imports");
  process.env.BACKUP_ROOT = path.join(workDir, "backups");
  process.env.LOG_LEVEL = "silent";
  process.env.PG_POOL_MAX = "1";
  // 集成测试要反复注册/登录，Argon2id 用小内存参数才跑得快（下限 8192）
  process.env.PASSWORD_HASH_MEMORY_KIB = "8192";

  const { loadConfig } = await import("../../src/config.js");
  const { createPool, installTypeParsers } = await import("../../src/db/index.js");
  const { runMigrations } = await import("../../src/db/migrator.js");
  const { buildApp } = await import("../../src/app.js");

  installTypeParsers();
  const config = loadConfig();
  const pool = createPool(config);
  await runMigrations(pool, path.resolve(process.cwd(), "src/db/migrations"));
  await pool.end();
  app = await buildApp({ config });
  await app.listen({ host: "127.0.0.1", port: HTTP_PORT });

  // 收藏目标：公开/私密/草稿各来一份，覆盖四种资源类型的存在性校验
  const { getContext } = await import("../../src/context.js");
  const db = getContext().db;
  const now = new Date();

  const article = (id: string, resourceType: "notes" | "essays", visibility: "public" | "private", status: "draft" | "published") => ({
    id,
    resource_type: resourceType,
    title: `集成测试 ${id}`,
    body: "正文内容足够长，仅用于收藏目标校验。",
    summary: null,
    category: null,
    tags: null,
    date: null,
    updated: null,
    mood: null,
    place: null,
    visibility,
    status,
    revision: 1,
    created_at: now,
    updated_at: now,
    published_at: status === "published" ? now : null,
    published_revision: status === "published" ? 1 : null,
    created_by: null
  });

  await db.insertInto("articles").values([
    article("it-fav-essay", "essays", "public", "published"),
    article("it-fav-essay-private", "essays", "private", "published"),
    article("it-fav-note", "notes", "public", "published"),
    article("it-fav-note-draft", "notes", "public", "draft")
  ]).execute();

  await db.insertInto("shelf_items").values([
    {
      id: "it-fav-shelf",
      kind: "book",
      title: "公开收藏",
      creator: "某作者",
      year: 2024,
      rating: "4.5",
      status: "done",
      date: null,
      tags: null,
      quote: null,
      review: null,
      cover: null,
      link: null,
      publication_status: "published" as const,
      visibility: "public" as const,
      cover_visibility: null,
      published_cover: null,
      revision: 1,
      created_at: now,
      updated_at: now,
      published_at: now,
      published_revision: 1,
      created_by: null
    },
    {
      id: "it-fav-shelf-draft",
      kind: "film",
      title: "草稿条目",
      creator: null,
      year: null,
      rating: null,
      status: "want",
      date: null,
      tags: null,
      quote: null,
      review: null,
      cover: null,
      link: null,
      publication_status: "draft" as const,
      visibility: "private" as const,
      cover_visibility: null,
      published_cover: null,
      revision: 1,
      created_at: now,
      updated_at: now,
      published_at: null,
      published_revision: null,
      created_by: null
    }
  ]).execute();

  const file = (id: string, visibility: "public" | "private") => ({
    id,
    name: `${id}.png`,
    ext: "png",
    mime: "image/png",
    kind: "image" as const,
    size: 1024,
    storage_key: `${id}.png`,
    visibility,
    status: "ready" as const,
    description: null,
    revision: 1,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    created_by: null
  });
  await db.insertInto("files").values([file("it-fav-file", "public"), file("it-fav-file-private", "private")]).execute();
});

after(async () => {
  if (app) await app.close();
  if (socketServer) await socketServer.stop();
  if (pglite) await pglite.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

interface CallOptions {
  payload?: unknown;
  headers?: Record<string, string>;
  /** 显式传 null 表示这次请求不带 cookie，默认沿用上一次登录留下的会话 */
  cookie?: string | null;
  /** false 表示故意不带 X-Requested-With，用来验证 CSRF 兜底 */
  marker?: boolean;
}

async function call(method: string, url: string, options: CallOptions = {}): Promise<any> {
  const headers: Record<string, string> = { origin: ORIGIN, ...options.headers };
  if (options.marker !== false) headers["x-requested-with"] = "entroaxiom";
  if (options.payload !== undefined) headers["content-type"] = "application/json";
  if (options.cookie) headers.cookie = options.cookie;
  const response = await app.inject({
    method: method as any,
    url,
    headers,
    payload: options.payload === undefined ? undefined : JSON.stringify(options.payload)
  });
  return {
    status: response.statusCode,
    headers: response.headers,
    data: envelope({ body: response.body }),
    setCookie: cookieFrom({ headers: response.headers }),
    setCookieRaw: rawSetCookie({ headers: response.headers })
  };
}

/** 注册限流是进程内状态：每个会注册的用例先清空，避免配额互相挤占。 */
async function resetRegisterLimit(): Promise<void> {
  const { memberRegisterLimiter } = await import("../../src/lib/rate-limit.js");
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) memberRegisterLimiter.reset(`register:${ip}`);
}

async function loginCookie(email: string, password: string): Promise<string> {
  const result = await call("POST", "/api/public/auth/login", { payload: { email, password }, cookie: null });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.setCookie;
}

test("注册成功：201、会员形状、HttpOnly + SameSite=Lax cookie", async () => {
  await resetRegisterLimit();
  const result = await call("POST", "/api/public/auth/register", {
    payload: { email: "  Member.One@Example.COM ", password: MEMBER_PASSWORD, nickname: "阿一" },
    cookie: null
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  const member = result.data.data.member;
  assert.equal(result.data.success, true);
  assert.equal(member.email, MEMBER_EMAIL);
  assert.equal(member.nickname, "阿一");
  assert.equal(member.avatar, null);
  assert.ok(member.id);
  assert.ok(typeof member.createdAt === "string" && member.createdAt.endsWith("Z"));
  const text = JSON.stringify(result.data);
  assert.equal(text.includes("password_hash"), false, text);
  assert.equal(text.includes("passwordHash"), false, text);
  assert.equal(text.includes("token"), false, text);
  assert.ok(result.setCookie.startsWith("mid="), result.setCookie);
  assert.ok(/HttpOnly/i.test(result.setCookieRaw), result.setCookieRaw);
  assert.ok(/SameSite=Lax/i.test(result.setCookieRaw), result.setCookieRaw);
  assert.ok(/Path=\//i.test(result.setCookieRaw), result.setCookieRaw);
});

test("不传昵称时默认取邮箱 @ 前缀", async () => {
  await resetRegisterLimit();
  const result = await call("POST", "/api/public/auth/register", {
    payload: { email: "quiet.reader@example.com", password: MEMBER_PASSWORD },
    cookie: null
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal(result.data.data.member.nickname, "quiet.reader");
});

test("注册时可以领星符：合法 avatar 生效，非法 avatar 422", async () => {
  await resetRegisterLimit();
  const withAvatar = await call("POST", "/api/public/auth/register", {
    payload: { email: "sigil@example.com", password: MEMBER_PASSWORD, nickname: "星符", avatar: "mars" },
    cookie: null
  });
  assert.equal(withAvatar.status, 201, JSON.stringify(withAvatar.data));
  assert.equal(withAvatar.data.data.member.avatar, "mars");

  await resetRegisterLimit();
  const invalid = await call("POST", "/api/public/auth/register", {
    payload: { email: "bad-sigil@example.com", password: MEMBER_PASSWORD, avatar: "pluto" },
    cookie: null
  });
  assert.equal(invalid.status, 422, JSON.stringify(invalid.data));
  assert.equal(invalid.data.error.code, "VALIDATION_ERROR");
  assert.ok(invalid.data.error.details.some((item: any) => item.loc.join(".") === "body.avatar"));
});

test("重复邮箱返回 409 EMAIL_TAKEN（大小写不同也算重复）", async () => {
  await resetRegisterLimit();
  await call("POST", "/api/public/auth/register", {
    payload: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
    cookie: null
  });
  const again = await call("POST", "/api/public/auth/register", {
    payload: { email: "MEMBER.ONE@example.com", password: MEMBER_PASSWORD },
    cookie: null
  });
  assert.equal(again.status, 409);
  assert.equal(again.data.error.code, "EMAIL_TAKEN");
});

test("弱口令返回 422，并且不会建出账号", async () => {
  await resetRegisterLimit();
  const weak = await call("POST", "/api/public/auth/register", {
    payload: { email: "weak@example.com", password: "abcdefghij" },
    cookie: null
  });
  assert.equal(weak.status, 422, JSON.stringify(weak.data));
  assert.equal(weak.data.error.code, "VALIDATION_ERROR");
  assert.ok(
    weak.data.error.details.some((item: any) => item.loc.join(".") === "body.password"),
    JSON.stringify(weak.data.error.details)
  );

  const login = await call("POST", "/api/public/auth/login", {
    payload: { email: "weak@example.com", password: "abcdefghij" },
    cookie: null
  });
  assert.equal(login.status, 401);
  assert.equal(login.data.error.code, "INVALID_CREDENTIALS");
});

test("库里只存 Argon2id 哈希，没有明文口令", async () => {
  const { getContext } = await import("../../src/context.js");
  const row = await getContext()
    .db.selectFrom("members")
    .select(["password_hash"])
    .where("email", "=", MEMBER_EMAIL)
    .executeTakeFirstOrThrow();
  assert.notEqual(row.password_hash, MEMBER_PASSWORD);
  assert.ok(row.password_hash.startsWith("$argon2id$"), row.password_hash);
  assert.equal(row.password_hash.includes(MEMBER_PASSWORD), false);
});

test("登录成功拿到新 cookie；错误口令与不存在邮箱都是 401 INVALID_CREDENTIALS", async () => {
  const ok = await call("POST", "/api/public/auth/login", {
    payload: { email: "  Member.One@Example.com ", password: MEMBER_PASSWORD },
    cookie: null
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.data.member.email, MEMBER_EMAIL);
  assert.ok(ok.setCookie.startsWith("mid="), ok.setCookie);

  const wrongPassword = await call("POST", "/api/public/auth/login", {
    payload: { email: MEMBER_EMAIL, password: "Wrong-Pass-2026" },
    cookie: null
  });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.data.error.code, "INVALID_CREDENTIALS");

  const unknownEmail = await call("POST", "/api/public/auth/login", {
    payload: { email: "nobody@example.com", password: MEMBER_PASSWORD },
    cookie: null
  });
  assert.equal(unknownEmail.status, 401);
  assert.equal(unknownEmail.data.error.code, "INVALID_CREDENTIALS");
  // 两种失败必须同一句话，否则能被用来枚举邮箱
  assert.equal(unknownEmail.data.error.message, wrongPassword.data.error.message);
});

test("GET /auth/me：带 cookie 200，不带 cookie 401", async () => {
  const cookie = await loginCookie(MEMBER_EMAIL, MEMBER_PASSWORD);
  const me = await call("GET", "/api/public/auth/me", { cookie });
  assert.equal(me.status, 200, JSON.stringify(me.data));
  assert.equal(me.data.data.member.email, MEMBER_EMAIL);

  const anonymous = await call("GET", "/api/public/auth/me", { cookie: null });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.data.error.code, "UNAUTHORIZED");
});

test("PATCH /auth/me：昵称与 avatar 生效，非法 avatar 422，null 清空头像", async () => {
  const cookie = await loginCookie(MEMBER_EMAIL, MEMBER_PASSWORD);

  const patched = await call("PATCH", "/api/public/auth/me", {
    payload: { nickname: "  星野  ", avatar: "mars" },
    cookie
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.data.member.nickname, "星野");
  assert.equal(patched.data.data.member.avatar, "mars");

  const reread = await call("GET", "/api/public/auth/me", { cookie });
  assert.equal(reread.data.data.member.nickname, "星野");
  assert.equal(reread.data.data.member.avatar, "mars");

  const invalid = await call("PATCH", "/api/public/auth/me", { payload: { avatar: "pluto" }, cookie });
  assert.equal(invalid.status, 422, JSON.stringify(invalid.data));
  assert.equal(invalid.data.error.code, "VALIDATION_ERROR");

  const cleared = await call("PATCH", "/api/public/auth/me", { payload: { avatar: null }, cookie });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.data.member.avatar, null);
});

test("登出后 me 401；重复登出与无 cookie 登出仍是 200", async () => {
  const cookie = await loginCookie(MEMBER_EMAIL, MEMBER_PASSWORD);
  const logout = await call("POST", "/api/public/auth/logout", { cookie });
  assert.equal(logout.status, 200, JSON.stringify(logout.data));
  assert.equal(logout.data.data.ok, true);
  assert.match(logout.setCookieRaw, /mid=;/);
  assert.match(logout.setCookieRaw, /Expires=Thu, 01 Jan 1970/i);

  const afterLogout = await call("GET", "/api/public/auth/me", { cookie });
  assert.equal(afterLogout.status, 401);

  const again = await call("POST", "/api/public/auth/logout", { cookie });
  assert.equal(again.status, 200, JSON.stringify(again.data));

  const anonymous = await call("POST", "/api/public/auth/logout", { cookie: null });
  assert.equal(anonymous.status, 200, JSON.stringify(anonymous.data));
});

test("写接口缺 X-Requested-With 返回 403", async () => {
  await resetRegisterLimit();
  const register = await call("POST", "/api/public/auth/register", {
    payload: { email: "no-marker@example.com", password: MEMBER_PASSWORD },
    cookie: null,
    marker: false
  });
  assert.equal(register.status, 403);
  assert.equal(register.data.error.code, "FORBIDDEN");

  const cookie = await loginCookie(MEMBER_EMAIL, MEMBER_PASSWORD);
  const favorite = await call("PUT", "/api/public/favorites/essay/it-fav-essay", {
    cookie,
    marker: false
  });
  assert.equal(favorite.status, 403);
  assert.equal(favorite.data.error.code, "FORBIDDEN");
});

test("收藏需要登录：未登录 401", async () => {
  const list = await call("GET", "/api/public/favorites", { cookie: null });
  assert.equal(list.status, 401);
  assert.equal(list.data.error.code, "UNAUTHORIZED");

  const put = await call("PUT", "/api/public/favorites/essay/it-fav-essay", { cookie: null });
  assert.equal(put.status, 401);
  assert.equal(put.data.error.code, "UNAUTHORIZED");

  // 计数是匿名可读的聚合数字：访客打开详情页也要显示「N 人收藏」，不能要求登录
  const counts = await call("GET", "/api/public/favorites/counts?type=essay&ids=it-fav-essay", { cookie: null });
  assert.equal(counts.status, 200, JSON.stringify(counts.data));
  assert.equal(typeof counts.data.data.counts["it-fav-essay"], "number");
});

test("收藏公开随笔：成功、重复幂等、列表可见、取消后 active:false 且幂等", async () => {
  await resetRegisterLimit();
  const registered = await call("POST", "/api/public/auth/register", {
    payload: { email: "collector@example.com", password: MEMBER_PASSWORD, nickname: "收藏者" },
    cookie: null
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.data));
  const cookie = registered.setCookie;

  const first = await call("PUT", "/api/public/favorites/essay/it-fav-essay", { cookie });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.data.active, true);

  const duplicate = await call("PUT", "/api/public/favorites/essay/it-fav-essay", { cookie });
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.data));
  assert.equal(duplicate.data.data.active, true);

  const list = await call("GET", "/api/public/favorites", { cookie });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const items = list.data.data.items;
  assert.equal(items.length, 1, JSON.stringify(items));
  assert.equal(items[0].type, "essay");
  assert.equal(items[0].id, "it-fav-essay");
  assert.ok(typeof items[0].createdAt === "string" && items[0].createdAt.endsWith("Z"));

  const removed = await call("DELETE", "/api/public/favorites/essay/it-fav-essay", { cookie });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(removed.data.data.active, false);

  const empty = await call("GET", "/api/public/favorites", { cookie });
  assert.deepEqual(empty.data.data.items, []);

  const removeAgain = await call("DELETE", "/api/public/favorites/essay/it-fav-essay", { cookie });
  assert.equal(removeAgain.status, 200);
  assert.equal(removeAgain.data.data.active, false);
});

test("收藏不存在或未公开的内容返回 404", async () => {
  const cookie = await loginCookie("collector@example.com", MEMBER_PASSWORD);
  for (const [type, id] of [
    ["essay", "it-fav-essay-missing"],
    ["essay", "it-fav-essay-private"],
    ["note", "it-fav-note-draft"],
    ["shelf", "it-fav-shelf-draft"],
    ["file", "it-fav-file-private"]
  ] as const) {
    const result = await call("PUT", `/api/public/favorites/${type}/${id}`, { cookie });
    assert.equal(result.status, 404, `${type}/${id}: ${JSON.stringify(result.data)}`);
    assert.equal(result.data.error.code, "NOT_FOUND");
  }

  // 不支持的收藏类型直接 422
  const badType = await call("PUT", "/api/public/favorites/book/it-fav-shelf", { cookie });
  assert.equal(badType.status, 422, JSON.stringify(badType.data));
});

test("收藏计数：按 type 聚合，没人收藏的 id 记 0", async () => {
  const cookie = await loginCookie("collector@example.com", MEMBER_PASSWORD);
  for (const [type, id] of [
    ["essay", "it-fav-essay"],
    ["note", "it-fav-note"],
    ["shelf", "it-fav-shelf"],
    ["file", "it-fav-file"]
  ] as const) {
    const added = await call("PUT", `/api/public/favorites/${type}/${id}`, { cookie });
    assert.equal(added.status, 200, `${type}/${id}: ${JSON.stringify(added.data)}`);
  }

  const essayCounts = await call(
    "GET",
    "/api/public/favorites/counts?type=essay&ids=it-fav-essay,it-fav-essay-private,it-fav-note",
    { cookie }
  );
  assert.equal(essayCounts.status, 200, JSON.stringify(essayCounts.data));
  assert.deepEqual(essayCounts.data.data.counts, {
    "it-fav-essay": 1,
    "it-fav-essay-private": 0,
    "it-fav-note": 0
  });

  // 未登录访客读到的计数必须与登录用户一致
  const anonymous = await call("GET", "/api/public/favorites/counts?type=essay&ids=it-fav-essay", { cookie: null });
  assert.equal(anonymous.status, 200, JSON.stringify(anonymous.data));
  assert.deepEqual(anonymous.data.data.counts, { "it-fav-essay": 1 });

  const mixed = await call(
    "GET",
    "/api/public/favorites/counts?type=shelf&ids=it-fav-shelf,it-fav-shelf-draft",
    { cookie }
  );
  assert.deepEqual(mixed.data.data.counts, { "it-fav-shelf": 1, "it-fav-shelf-draft": 0 });

  // type 必填且只能是四种之一
  const noType = await call("GET", "/api/public/favorites/counts?ids=it-fav-essay", { cookie });
  assert.equal(noType.status, 422, JSON.stringify(noType.data));
  const badType = await call("GET", "/api/public/favorites/counts?type=article&ids=it-fav-essay", { cookie });
  assert.equal(badType.status, 422);

  // ids 最多 60 个
  const tooMany = Array.from({ length: 61 }, (_item, index) => `id-${index}`).join(",");
  const overLimit = await call("GET", `/api/public/favorites/counts?type=essay&ids=${tooMany}`, { cookie });
  assert.equal(overLimit.status, 422, JSON.stringify(overLimit.data));
});

test("注册限流：同一 IP 一小时内第 6 次返回 429", async () => {
  await resetRegisterLimit();
  const statuses: number[] = [];
  for (let index = 0; index < 6; index += 1) {
    const result = await call("POST", "/api/public/auth/register", {
      payload: { email: `rate-limit-${index}@example.com`, password: MEMBER_PASSWORD },
      cookie: null
    });
    statuses.push(result.status);
    if (index < 5) assert.equal(result.status, 201, `第 ${index + 1} 次注册：${JSON.stringify(result.data)}`);
    else {
      assert.equal(result.status, 429, JSON.stringify(result.data));
      assert.equal(result.data.error.code, "RATE_LIMITED");
      assert.ok(result.data.error.details.retryAfter > 0, JSON.stringify(result.data.error.details));
    }
  }
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
});
