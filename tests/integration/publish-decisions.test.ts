import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { FastifyInstance } from "fastify";

/**
 * §5 / §6 回归：
 *   - 只有 publish 才返回资源决策，visibility 返回空数组；
 *   - visibility 不复制、不改变文件可见性；
 *   - 文章发布后核对访客正文、文件路由、原件可见性和磁盘文件；
 *   - 书架 sharedWithPrivate 反映"是否还被其它未公开内容引用"（自身 cover 不算）；
 *   - 书架发布对决策做严格校验：未知决策 / 非封面文件 / 重复 fileId 都 4xx，
 *     且失败后文件可见性、磁盘文件、审计都不变。
 */
const PG_PORT = 5593;
const HTTP_PORT = 5592;
const BASE_URL = `http://127.0.0.1:${HTTP_PORT}`;
const ORIGIN = "http://127.0.0.1:8000";
const PASSWORD = "admin-password-1234";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE = Buffer.concat([PNG, Buffer.alloc(1024, 0x22)]);

let pglite: PGlite;
let socketServer: PGLiteSocketServer;
let app: FastifyInstance;
let workDir: string;
let cookie = "";

async function call(
  method: string,
  url: string,
  opts: { payload?: unknown; cookie?: string } = {}
): Promise<{ status: number; data: any; headers: Headers }> {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    cookie: opts.cookie ?? cookie
  };
  if (opts.payload !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(BASE_URL + url, {
    method,
    headers,
    body: JSON.stringify(opts.payload)
  });
  return { status: response.status, data: await response.json(), headers: response.headers };
}

async function uploadPrivate(name: string): Promise<{ id: string; revision: number }> {
  const form = new FormData();
  form.append("visibility", "private");
  form.append(
    "file",
    new Blob([new Uint8Array(IMAGE)], { type: "image/png" }),
    name
  );
  const response = await fetch(BASE_URL + "/api/admin/files", {
    method: "POST",
    headers: { origin: ORIGIN, cookie },
    body: form
  });
  const body: any = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  assert.equal(body.data.visibility, "private");
  return { id: body.data.id, revision: body.data.revision };
}

async function storedFiles() {
  const root = path.join(workDir, "uploads");
  const [published, original] = await Promise.all([
    readdir(path.join(root, "public")),
    readdir(path.join(root, "private"))
  ]);
  return { public: published.sort(), private: original.sort() };
}

before(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "entroaxiom-decisions-"));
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

  const { loadConfig } = await import("../../src/config.js");
  const { createPool, installTypeParsers } = await import("../../src/db/index.js");
  const { runMigrations } = await import("../../src/db/migrator.js");
  const { buildApp } = await import("../../src/app.js");
  const { createAdminUser } = await import("../../src/modules/admin/users.js");

  installTypeParsers();
  const config = loadConfig();
  const pool = createPool(config);
  await runMigrations(pool, path.resolve(process.cwd(), "src/db/migrations"));
  await pool.end();
  app = await buildApp({ config });
  await app.listen({ host: "127.0.0.1", port: HTTP_PORT });

  await createAdminUser(app.ctx.db, {
    username: "admin",
    password: PASSWORD,
    nickname: "站长",
    memoryKib: 8192
  });
  const login = await call("POST", "/api/admin/login", {
    payload: { username: "admin", password: PASSWORD },
    cookie: ""
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const raw = login.data.data;
  assert.ok(raw.accessToken);
  cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.ok(cookie.startsWith("sid="));
});

after(async () => {
  if (app) await app.close();
  if (socketServer) await socketServer.stop();
  if (pglite) await pglite.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

// ------------------------------------------------------------ §5 文章可见性 vs 发布

test("§5 文章：publish 预检返回资源决策，visibility 预检返回空数组", async () => {
  const file = await uploadPrivate("article-cover.png");
  const created = await call("POST", "/api/admin/articles/notes", {
    payload: {
      id: "it-decisions",
      title: "决策测试",
      body: `![图](asset:${file.id})\n\n正文内容足够长，用来触发预检流程。`
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const revision = created.data.data.revision;

  const publishCheck = await call("POST", "/api/admin/articles/notes/it-decisions/publication-check", {
    payload: { action: "publish", baseRevision: revision }
  });
  assert.equal(publishCheck.status, 200, JSON.stringify(publishCheck.data));
  assert.equal(publishCheck.data.data.assetDecisions.length, 1);
  assert.equal(publishCheck.data.data.assetDecisions[0].fileId, file.id);
  assert.equal(
    publishCheck.data.data.assetDecisions[0].sharedWithPrivate,
    false,
    "只被自己引用时不应报共享"
  );

  const visibilityCheck = await call(
    "POST",
    "/api/admin/articles/notes/it-decisions/publication-check",
    { payload: { action: "visibility", baseRevision: revision, targetVisibility: "public" } }
  );
  assert.equal(visibilityCheck.status, 200, JSON.stringify(visibilityCheck.data));
  assert.deepEqual(
    visibilityCheck.data.data.assetDecisions,
    [],
    "只改可见范围不应返回资源决策"
  );
  assert.equal(visibilityCheck.data.data.canProceed, true);
});

test("§5 文章：切到 public 后文件仍是 private，公开地址 404（不复制、不公开）", async () => {
  const detail = await call("GET", "/api/admin/articles/notes/it-decisions");
  const revision = detail.data.data.revision;
  const before = await storedFiles();

  const check = await call("POST", "/api/admin/articles/notes/it-decisions/publication-check", {
    payload: { action: "visibility", baseRevision: revision, targetVisibility: "public" }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));

  const patch = await call("PATCH", "/api/admin/articles/notes/it-decisions/visibility", {
    payload: {
      visibility: "public",
      baseRevision: revision,
      checkId: check.data.data.checkId
    }
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.data));
  assert.equal(patch.data.data.visibility, "public");

  const assets = patch.data.data.assets;
  assert.equal(assets.length, 1);
  assert.equal(assets[0].visibility, "private", "改可见范围不能顺手把文件转公开");
  assert.equal(assets[0].publicSrc, null);
  assert.equal(assets[0].fileId, detail.data.data.assets[0].fileId);

  const fileDetail = await call("GET", `/api/admin/files/${assets[0].fileId}`);
  assert.equal(fileDetail.data.data.visibility, "private");
  assert.equal(fileDetail.data.data.publicSrc, null);
  assert.equal((await fetch(`${BASE_URL}/uploads/public/${assets[0].fileId}.png`)).status, 404);
  assert.deepEqual(await storedFiles(), before, "改可见范围不应产生任何文件副本");
});

for (const decision of ["copy-public", "make-public"] as const) {
  test(`§5 文章：${decision} 公开正文引用正确，文件路径和原件可见性符合决策`, async () => {
    const before = await storedFiles();
    const file = await uploadPrivate(`${decision}.png`);
    const originalName = `${file.id}.png`;
    const copy = decision === "copy-public";
    const publicName = copy ? `${file.id}-pub.png` : originalName;
    const publicUrl = `/uploads/public/${publicName}`;
    const id = `it-${decision}`;
    const article = `/api/admin/articles/notes/${id}`;
    const body = `![配图](asset:${file.id})\n\n[查看原图](asset:${file.id})`;
    const created = await call("POST", "/api/admin/articles/notes", {
      payload: { id, title: "公开图片测试", body }
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const scope = { baseRevision: created.data.data.revision, targetVisibility: "public" };
    const check = await call("POST", `${article}/publication-check`, {
      payload: { ...scope, action: "publish" }
    });
    assert.equal(check.status, 200, JSON.stringify(check.data));
    assert.equal(check.data.data.canProceed, true);
    assert.equal(check.data.data.assetDecisions.length, 1, "同一张图片只需要一次决策");
    assert.equal(check.data.data.assetDecisions[0].fileId, file.id);
    const publish = await call("POST", `${article}/publish`, {
      payload: {
        ...scope,
        checkId: check.data.data.checkId,
        confirmed: true,
        assetDecisions: [{ fileId: file.id, decision }]
      }
    });
    assert.equal(publish.status, 200, JSON.stringify(publish.data));
    assert.equal(publish.data.data.body, body, "编辑稿仍使用原始资源 ID");
    const visitor = await call("GET", `/api/public/notes/${id}`, { cookie: "" });
    assert.equal(visitor.status, 200, JSON.stringify(visitor.data));
    assert.equal(visitor.data.data.body, `![配图](${publicUrl})\n\n[查看原图](${publicUrl})`);
    assert.deepEqual(await storedFiles(), {
      public: [...before.public, publicName].sort(),
      private: copy ? [...before.private, originalName].sort() : before.private
    });

    const visible = await fetch(BASE_URL + publicUrl);
    assert.equal(visible.status, 200);
    assert.deepEqual(Buffer.from(await visible.arrayBuffer()), IMAGE);
    const original = await call("GET", `/api/admin/files/${file.id}`);
    assert.equal(original.status, 200);
    assert.equal(original.data.data.visibility, copy ? "private" : "public");
    assert.equal(original.data.data.publicSrc, copy ? null : publicUrl);
    const content = await fetch(`${BASE_URL}/api/admin/files/${file.id}/content`, {
      headers: { origin: ORIGIN, cookie }
    });
    assert.equal(content.status, 200);
    assert.deepEqual(Buffer.from(await content.arrayBuffer()), IMAGE);
    assert.equal((await fetch(`${BASE_URL}/uploads/private/${originalName}`)).status, 404);
    if (copy) {
      assert.equal((await fetch(`${BASE_URL}/uploads/public/${originalName}`)).status, 404);
    }
  });
}

// ------------------------------------------------------------ §6 书架 sharedWithPrivate

let shelfSeq = 0;

async function createShelfWithCover(coverId: string): Promise<string> {
  shelfSeq += 1;
  const created = await call("POST", "/api/admin/shelf", {
    payload: {
      id: `it-shelf-${shelfSeq}`,
      kind: "book",
      title: "封面决策测试",
      creator: "某人",
      status: "done",
      cover: `asset:${coverId}`
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return created.data.data.id;
}

let shelfIdForLater = "";

test("§6 书架：只被自己封面引用时 sharedWithPrivate=false", async () => {
  const cover = await uploadPrivate("shelf-cover.png");
  const id = await createShelfWithCover(cover.id);
  shelfIdForLater = id;
  const detail = await call("GET", `/api/admin/shelf/${id}`);

  const check = await call("POST", `/api/admin/shelf/${id}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.equal(check.data.data.assetDecisions.length, 1);
  assert.equal(check.data.data.assetDecisions[0].sharedWithPrivate, false);
  assert.match(String(check.data.data.assetDecisions[0].reason), /私密/);
});

test("§6 书架：同一文件被另一篇私密文章引用时 sharedWithPrivate=true", async () => {
  const cover = await uploadPrivate("shelf-cover-shared.png");
  const id = await createShelfWithCover(cover.id);

  const article = await call("POST", "/api/admin/articles/notes", {
    payload: {
      id: "it-decisions-shared",
      title: "同图文章",
      body: `![共用](asset:${cover.id})\n\n正文内容足够长，用来制造共享引用。`
    }
  });
  assert.equal(article.status, 201, JSON.stringify(article.data));

  const detail = await call("GET", `/api/admin/shelf/${id}`);
  const check = await call("POST", `/api/admin/shelf/${id}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.equal(
    check.data.data.assetDecisions[0].sharedWithPrivate,
    true,
    "还应识别出被其它未公开内容引用"
  );
  assert.match(String(check.data.data.assetDecisions[0].reason), /copy-public/);
});

test("§6 书架：visibility 预检不返回资源决策", async () => {
  const detail = await call("GET", `/api/admin/shelf/${shelfIdForLater}`);
  const check = await call("POST", `/api/admin/shelf/${shelfIdForLater}/publication-check`, {
    payload: { action: "visibility", baseRevision: detail.data.data.revision, targetVisibility: "public" }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.deepEqual(check.data.data.assetDecisions, []);
});

// ------------------------------------------------------------ §6 决策严格校验

test("§6 书架发布：未知决策 4xx，且文件可见性与磁盘文件都不变", async () => {
  const cover = await uploadPrivate("shelf-bad-decision.png");
  const id = await createShelfWithCover(cover.id);
  const detail = await call("GET", `/api/admin/shelf/${id}`);
  const filesBefore = await storedFiles();

  const check = await call("POST", `/api/admin/shelf/${id}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  const publish = await call("POST", `/api/admin/shelf/${id}/publish`, {
    payload: {
      baseRevision: detail.data.data.revision,
      checkId: check.data.data.checkId,
      confirmed: true,
      assetDecisions: [{ fileId: cover.id, decision: "publish-anyway" }]
    }
  });
  assert.equal(publish.status, 422, JSON.stringify(publish.data));
  assert.equal(publish.data.error.code, "VALIDATION_ERROR");
  assert.match(JSON.stringify(publish.data.error.details), /未知的资源处理方式/);

  const fileDetail = await call("GET", `/api/admin/files/${cover.id}`);
  assert.equal(fileDetail.data.data.visibility, "private", "失败后不能悄悄改文件可见性");
  assert.deepEqual(await storedFiles(), filesBefore, "失败后不能留下孤儿副本");

  const shelfDetail = await call("GET", `/api/admin/shelf/${id}`);
  assert.equal(shelfDetail.data.data.publicationStatus, "draft", "失败后不能部分提交");
});

test("§6 书架发布：非封面 fileId 4xx", async () => {
  const other = await uploadPrivate("shelf-not-cover.png");
  const detail = await call("GET", `/api/admin/shelf/${shelfIdForLater}`);
  const check = await call("POST", `/api/admin/shelf/${shelfIdForLater}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  const publish = await call("POST", `/api/admin/shelf/${shelfIdForLater}/publish`, {
    payload: {
      baseRevision: detail.data.data.revision,
      checkId: check.data.data.checkId,
      confirmed: true,
      assetDecisions: [{ fileId: other.id, decision: "make-public" }]
    }
  });
  assert.equal(publish.status, 422, JSON.stringify(publish.data));
  assert.match(JSON.stringify(publish.data.error.details), /不是本条目的封面/);
  const otherDetail = await call("GET", `/api/admin/files/${other.id}`);
  assert.equal(otherDetail.data.data.visibility, "private");
});

test("§6 书架发布：同一 fileId 重复决策 4xx", async () => {
  const detail = await call("GET", `/api/admin/shelf/${shelfIdForLater}`);
  const coverId = detail.data.data.cover.slice("asset:".length);
  const check = await call("POST", `/api/admin/shelf/${shelfIdForLater}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  const publish = await call("POST", `/api/admin/shelf/${shelfIdForLater}/publish`, {
    payload: {
      baseRevision: detail.data.data.revision,
      checkId: check.data.data.checkId,
      confirmed: true,
      assetDecisions: [
        { fileId: coverId, decision: "keep-private" },
        { fileId: coverId, decision: "make-public" }
      ]
    }
  });
  assert.equal(publish.status, 422, JSON.stringify(publish.data));
  assert.match(JSON.stringify(publish.data.error.details), /多条处理决策/);
});

test("§6 书架发布：不传 decisions 时封面保持私密，coverUrl 为 null", async () => {
  const cover = await uploadPrivate("shelf-keep-private.png");
  const id = await createShelfWithCover(cover.id);
  const detail = await call("GET", `/api/admin/shelf/${id}`);
  const check = await call("POST", `/api/admin/shelf/${id}/publication-check`, {
    payload: { action: "publish", baseRevision: detail.data.data.revision }
  });
  const publish = await call("POST", `/api/admin/shelf/${id}/publish`, {
    payload: {
      baseRevision: detail.data.data.revision,
      checkId: check.data.data.checkId,
      confirmed: true
    }
  });
  assert.equal(publish.status, 200, JSON.stringify(publish.data));
  assert.equal(publish.data.data.publicationStatus, "published");
  assert.equal(publish.data.data.coverUrl, null, "未给决策时必须按 keep-private 处理");
  assert.equal(publish.data.data.coverVisibility, "private");

  const fileDetail = await call("GET", `/api/admin/files/${cover.id}`);
  assert.equal(fileDetail.data.data.visibility, "private");
});
