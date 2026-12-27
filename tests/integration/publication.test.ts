import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/index.js";
import { loadMigrations, runMigrations } from "../../src/db/migrator.js";
import { addFavorite, favoriteCounts, listFavorites } from "../../src/modules/favorites/service.js";
import { createAdminUser } from "../../src/modules/admin/users.js";

const port = 5663;
const origin = "http://127.0.0.1:8000";
const memberId = "11111111-1111-4111-8111-111111111111";
let pg: PGlite;
let server: PGLiteSocketServer;
let app: FastifyInstance;
let workDir: string;
let cookie: string;

before(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "entroaxiom-publication-"));
  pg = await PGlite.create();
  server = new PGLiteSocketServer({ db: pg, port, host: "127.0.0.1" });
  await server.start();
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    PUBLIC_ORIGIN: origin,
    LOG_LEVEL: "silent",
    PG_POOL_MAX: "1",
    PASSWORD_HASH_MEMORY_KIB: "8192"
  }, workDir);

  // Exercise the real migration runner with live data at the previous schema version.
  const directory = path.resolve("src/db/migrations");
  for (const migration of await loadMigrations(directory)) {
    if (migration.version < "0004") await copyFile(migration.filePath, path.join(workDir, path.basename(migration.filePath)));
  }
  const pool = createPool(config);
  try {
    await runMigrations(pool, workDir);
    await pool.query(`
      insert into articles (id, resource_type, status, visibility, revision, published_revision, title, body) values
        ('unchanged', 'notes', 'published', 'private', 4, 2, '标题', '旧正文'),
        ('modified', 'notes', 'published', 'public', 4, 2, '标题', '工作稿'),
        ('changed-tags', 'notes', 'published', 'public', 4, 2, '标题', '旧正文'),
        ('with-assets', 'notes', 'published', 'public', 4, 2, '标题', 'asset:original');
      insert into article_versions (article_id, version, source, title, body)
        select id, 1, 'publish', title, case when id = 'with-assets' then body else '旧正文' end from articles;
      insert into published_article_snapshots (article_id, published_revision, public_title, public_body)
        select id, 2, title, case when id = 'with-assets' then '/uploads/public/original-pub.png' else '旧正文' end
        from articles;
      update articles set tags = array['标签'] where id = 'changed-tags';
      insert into files (id, name, ext, mime, kind, size, storage_key, visibility) values
        ('original', 'A', 'png', 'image/png', 'image', 1, 'original.png', 'private'),
        ('original-pub', 'A', 'png', 'image/png', 'image', 1, 'original-pub.png', 'public');
      insert into shelf_items (id, kind, title, publication_status, visibility, cover, published_cover) values
        ('previous', 'book', '旧书', 'published', 'public', 'asset:original', '/uploads/public/original-pub.png');
      insert into members (id, email, password_hash, nickname) values
        ('${memberId}', 'reader@example.com', 'unused', 'reader');
      insert into member_favorites (member_id, resource_type, resource_id) values
        ('${memberId}', 'shelf', 'previous'), ('${memberId}', 'note', 'removed');
    `);
    await runMigrations(pool, directory);
  } finally {
    await pool.end();
  }

  const { buildApp } = await import("../../src/app.js");
  app = await buildApp({ config });
  const credentials = { username: "admin", password: "test-publication-password" };
  await createAdminUser(app.ctx.db, { ...credentials, nickname: "站长", memoryKib: 8192 });
  const login = await app.inject({ method: "POST", url: "/api/admin/login", headers: { origin }, payload: credentials });
  assert.equal(login.statusCode, 200);
  cookie = login.cookies.map(item => `${item.name}=${item.value}`).join("; ");
});

after(async () => {
  if (app) await app.close();
  if (server) await server.stop();
  if (pg) await pg.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

async function request(method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) {
  const response = await app.inject({ method, url, headers: { origin, cookie }, payload });
  assert.ok(response.statusCode < 300, `${method} ${url} ${response.body}`);
  return response.json().data;
}

async function publish(url: string, baseRevision: number) {
  const scope = { baseRevision, targetVisibility: "public" };
  const check = await request("POST", url + "/publication-check", { ...scope, action: "publish" });
  return request("POST", url + "/publish", { ...scope, checkId: check.checkId, confirmed: true });
}

async function changeVisibility(url: string, baseRevision: number, visibility: string) {
  const check = await request("POST", url + "/publication-check", {
    action: "visibility", targetVisibility: visibility, baseRevision
  });
  return request("PATCH", url + "/visibility", { baseRevision, visibility, checkId: check.checkId });
}

test("升级时区分纯权限变更与未发布工作稿，冻结公开封面并隔离孤立收藏", async () => {
  assert.equal((await request("GET", "/api/admin/articles/notes/unchanged")).hasUnpublishedChanges, false);
  assert.equal((await request("GET", "/api/admin/articles/notes/modified")).hasUnpublishedChanges, true);
  assert.equal((await request("GET", "/api/admin/articles/notes/changed-tags")).hasUnpublishedChanges, true);
  assert.equal((await request("GET", "/api/admin/articles/notes/with-assets")).hasUnpublishedChanges, false);
  assert.equal((await request("GET", "/api/public/notes/modified")).body, "旧正文");
  assert.equal((await request("GET", "/api/public/shelf/previous")).cover, "/uploads/public/original-pub.png");
  const { db } = app.ctx;
  const refs = await db.selectFrom("file_references").select("file_id").where("usage", "=", "published").execute();
  assert.deepEqual(refs, [{ file_id: "original-pub" }]);
  await request("POST", "/api/admin/articles/notes", { id: "removed", title: "重新创建", body: "新内容" });
  assert.deepEqual(await favoriteCounts(db, "note", ["removed"]), { removed: 0 });
  assert.deepEqual(await favoriteCounts(db, "shelf", ["previous"]), { previous: 1 });
  const archived = await app.ctx.pool.query("select resource_id from member_favorites_legacy");
  assert.deepEqual(archived.rows, [{ resource_id: "removed" }]);
});

test("文章可见性与正文版本独立，列表按内容变化筛选，撤回后回到草稿", async () => {
  const base = "/api/admin/articles/notes";
  const draft = { id: "revision-test", title: "初版", body: "中文🌙", date: "2026-01-01", updated: "2026-01-01" };
  const url = base + "/" + draft.id;
  const created = await request("POST", base, draft);
  const published = await publish(url, created.revision);
  assert.equal(published.hasUnpublishedChanges, false);
  const hidden = await changeVisibility(url, published.revision, "private");
  assert.equal(hidden.hasUnpublishedChanges, false);
  const visible = await changeVisibility(url, hidden.revision, "public");
  const same = await request("PUT", url, { ...draft, baseRevision: visible.revision });
  assert.equal(same.hasUnpublishedChanges, false);
  const saved = await request("PUT", url, { ...draft, tags: ["工作稿"], baseRevision: same.revision });
  assert.equal(saved.hasUnpublishedChanges, true);
  const list = await request("GET", base + "?hasUnpublishedChanges=true&keyword=revision-test");
  assert.equal(list.items[0].charCount, 3);
  assert.equal(list.items[0].hasUnpublishedChanges, true);
  assert.equal((await request("GET", "/api/public/notes/revision-test")).tags, null);
  const next = await publish(url, saved.revision);
  assert.deepEqual((await request("GET", "/api/public/notes/revision-test")).tags, ["工作稿"]);
  const latestVersion = await app.ctx.db.selectFrom("article_versions").select("tags")
    .where("article_id", "=", draft.id).orderBy("version", "desc").executeTakeFirstOrThrow();
  assert.deepEqual(latestVersion.tags, ["工作稿"]);
  const withdrawn = await request("POST", url + "/unpublish", { baseRevision: next.revision });
  assert.equal(withdrawn.hasUnpublishedChanges, true);
  assert.equal((await request("GET", base + "?hasUnpublishedChanges=false&keyword=revision-test")).total, 0);
});

test("书架改稿保留线上内容与收藏摘要，重新发布切换快照，复用 ID 时清空原计数", async () => {
  const { db } = app.ctx;
  const draft = { id: "shelf-test", title: "首版", kind: "book", review: "旧短评", cover: "asset:original", date: "2026-01-01" };
  const url = "/api/admin/shelf/" + draft.id;
  const created = await request("POST", "/api/admin/shelf", draft);
  const published = await publish(url, created.revision);
  assert.equal(published.hasUnpublishedChanges, false);
  assert.equal(published.coverUrl, null);
  const refs = await db.selectFrom("file_references").select("usage").where("target_id", "=", draft.id).execute();
  assert.deepEqual(refs, [{ usage: "cover" }]);
  await addFavorite(db, memberId, "shelf", draft.id);
  const hidden = await changeVisibility(url, published.revision, "private");
  assert.equal(hidden.hasUnpublishedChanges, false);
  const summary = async () => (await listFavorites(db, memberId)).find(item => item.id === draft.id)?.summary;
  assert.equal(await summary(), null);
  const visible = await changeVisibility(url, hidden.revision, "public");
  const edited = await request("PUT", url, {
    ...draft, baseRevision: visible.revision, title: "新版", review: "新短评", cover: "asset:original-pub"
  });
  assert.equal(edited.hasUnpublishedChanges, true);
  const adminList = await request("GET", "/api/admin/shelf?keyword=新版");
  assert.equal(adminList.items[0].hasUnpublishedChanges, true);
  assert.equal(adminList.items[0].coverShared, true);
  assert.equal(adminList.items[0].coverVisibility, "public");
  const old = await request("GET", "/api/public/shelf/shelf-test");
  assert.equal(old.review, "旧短评");
  assert.equal(old.cover, null);
  assert.equal((await summary())?.title, "首版");
  const next = await publish(url, edited.revision);
  assert.equal(next.hasUnpublishedChanges, false);
  assert.equal((await summary())?.title, "新版");
  const fresh = await request("GET", "/api/public/shelf/shelf-test");
  assert.equal(fresh.review, "新短评");
  assert.equal(fresh.cover, "/uploads/public/original-pub.png");
  const result = await app.inject({ method: "DELETE", url, headers: { cookie, origin, "if-match": String(next.revision) } });
  assert.equal(result.statusCode, 200, result.body);
  await request("POST", "/api/admin/shelf", draft);
  assert.equal((await favoriteCounts(db, "shelf", [draft.id]))[draft.id], 0);
  assert.equal(await summary(), undefined);
});

for (const scenario of [
  {
    name: "文章",
    base: "/api/admin/articles/notes",
    publicUrl: "/api/public/notes/hide-note",
    draft: { id: "hide-note", title: "已发布的文章", body: "可见的正文" },
    changes: { body: "![新图](asset:missing) ![私密图](asset:original)" },
    errorCode: "DANGLING_REF"
  },
  {
    name: "书架",
    base: "/api/admin/shelf",
    publicUrl: "/api/public/shelf/hide-book",
    draft: { id: "hide-book", title: "已发布的书", kind: "book" },
    changes: { cover: "asset:missing" },
    errorCode: "DANGLING_COVER"
  }
]) {
  test(scenario.name + "工作稿引用失效时仍能把已发布快照设为私密，发布继续受阻", async () => {
    const url = scenario.base + "/" + scenario.draft.id;
    const draft = await request("POST", scenario.base, scenario.draft);
    const published = await publish(url, draft.revision);
    const saved = await request("PUT", url, {
      ...scenario.draft, ...scenario.changes, baseRevision: published.revision
    });
    const baseRevision = saved.revision;
    const check = await request("POST", url + "/publication-check", {
      action: "publish", baseRevision, targetVisibility: "private"
    });
    assert.equal(check.canProceed, false);
    assert.ok(check.checks.some((item: { code: string }) => item.code === scenario.errorCode));
    const rejected = await app.inject({
      method: "POST", url: url + "/publish", headers: { origin, cookie },
      payload: { baseRevision, checkId: check.checkId, targetVisibility: "private", confirmed: true }
    });
    assert.equal(rejected.statusCode, 409);
    assert.equal((await request("GET", scenario.publicUrl)).title, scenario.draft.title);

    const hide = await request("POST", url + "/publication-check", {
      action: "visibility", baseRevision, targetVisibility: "private"
    });
    assert.equal(hide.canProceed, true);
    assert.deepEqual(hide.assetDecisions, []);
    const hidden = await request("PATCH", url + "/visibility", {
      baseRevision, checkId: hide.checkId, visibility: "private"
    });
    assert.equal(hidden.visibility, "private");
    assert.equal(hidden.hasUnpublishedChanges, true);
    assert.equal(hidden.publishedRevision, published.publishedRevision);
    assert.equal((await app.inject({ method: "GET", url: scenario.publicUrl })).statusCode, 404);
  });

  test(scenario.name + "删除后复用 ID 和版本号，旧预检凭据无法发布新内容", async () => {
    const draft = { ...scenario.draft, id: "reuse-" + scenario.draft.id };
    const url = scenario.base + "/" + draft.id;
    const { revision } = await request("POST", scenario.base, draft);
    const check = await request("POST", url + "/publication-check", {
      action: "publish", baseRevision: revision, targetVisibility: "public"
    });
    assert.equal(check.canProceed, true);
    const deleted = await app.inject({
      method: "DELETE", url, headers: { origin, cookie, "if-match": String(revision) }
    });
    assert.equal(deleted.statusCode, 200, deleted.body);
    const newItem = await request("POST", scenario.base, { ...draft, title: "同名新内容" });
    assert.equal(newItem.revision, revision);
    const stale = await app.inject({
      method: "POST", url: url + "/publish", headers: { origin, cookie },
      payload: { baseRevision: revision, checkId: check.checkId, targetVisibility: "public", confirmed: true }
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, "CHECK_MISMATCH");
    assert.equal((await publish(url, revision)).title, "同名新内容");
  });
}
