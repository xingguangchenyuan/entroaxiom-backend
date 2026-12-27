import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { FastifyInstance } from "fastify";
import { runWithContext } from "../../src/context.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  cancelJob, claimArchive, cleanupArchiveJobs, completeArchive, enqueueArchive, failArchive, jobFile, renewLease
} from "../../src/modules/imports/queue.js";
import { commitStagedFile, listStorageIntents, lockStoragePath, stageStoredFile, storedPath } from "../../src/modules/assets/storage.js";
import { recoverStorageIntents, retryStorageCleanups } from "../../src/modules/assets/storage-cleanup.js";

/**
 * §8 并发语义回归。
 *
 * 这里有两类用例：
 *
 * 1. 顺序单次消费（默认就跑）：checkId 重放必须被拒。这条不需要真并发，
 *    验证的是"凭据消费是原子的、不会被重复使用"。
 *
 * 2. 真实竞争（需要 `PG_REAL_INTEGRATION=1` 指向真 PostgreSQL 16）：
 *    同一 Cookie 并发 refresh、同一 revision 并发保存、同一 checkId 并发发布，
 *    都必须"恰好一个成功"。
 *
 * 为什么第 2 类默认跳过：本机验收用的是 PGlite + pglite-socket，它一次只接受
 * 一条连接（多连接会 ECONNRESET），PG_POOL_MAX 只能设 1，所有请求会被串行化，
 * 那样测出来的"并发"是假的。所以真并发必须在真 PG16 上跑，命令见 README：
 *   PG_REAL_INTEGRATION=1 DATABASE_URL=... npm run test:integration
 */
const REAL_PG = process.env.PG_REAL_INTEGRATION === "1";
const POOL_MAX = REAL_PG ? 5 : 1;
const SKIP_REASON =
  "需要真 PostgreSQL 16（PG_REAL_INTEGRATION=1）；PGlite socket 只支持单连接，无法制造真实竞争";

const PG_PORT = Number(process.env.TEST_PG_PORT ?? 5591);
const HTTP_PORT = Number(process.env.TEST_HTTP_PORT ?? 5590);
const ORIGIN = "http://127.0.0.1:8000";
const PASSWORD = "admin-password-1234";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let pglite: PGlite | null = null;
let socketServer: PGLiteSocketServer | null = null;
let app: FastifyInstance;
let workDir: string;
let cookie = "";

async function inject(
  method: string,
  url: string,
  opts: { payload?: unknown; cookie?: string; asyncJob?: boolean } = {}
): Promise<{ status: number; data: any; setCookie: string | null }> {
  const headers: Record<string, string> = { origin: ORIGIN, cookie: opts.cookie ?? cookie };
  if (opts.asyncJob) headers.prefer = "respond-async";
  if (opts.payload !== undefined) headers["content-type"] = "application/json";
  const response = await app.inject({
    method: method as any,
    url,
    headers,
    payload: opts.payload === undefined ? undefined : JSON.stringify(opts.payload)
  });
  const raw = response.headers["set-cookie"];
  return {
    status: response.statusCode,
    data: JSON.parse(response.body),
    setCookie: raw ? String(Array.isArray(raw) ? raw[0] : raw).split(";")[0] : null
  };
}

async function login(): Promise<string> {
  const result = await inject("POST", "/api/admin/login", {
    payload: { username: "admin", password: PASSWORD },
    cookie: ""
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.ok(result.setCookie && result.setCookie.startsWith("sid="));
  return result.setCookie;
}

async function upload(name: string, visibility: "public" | "private"): Promise<{ id: string }> {
  const form = new FormData();
  form.append("visibility", visibility);
  form.append(
    "file",
    new Blob([new Uint8Array(Buffer.concat([PNG, Buffer.alloc(512, 0x33)]))], { type: "image/png" }),
    name
  );
  const response = await fetch(`http://127.0.0.1:${HTTP_PORT}/api/admin/files`, {
    method: "POST",
    headers: { origin: ORIGIN, cookie },
    body: form
  });
  const body: any = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return { id: body.data.id };
}

before(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "entroaxiom-concurrency-"));

  if (REAL_PG) {
    assert.ok(process.env.DATABASE_URL, "PG_REAL_INTEGRATION=1 时必须提供 DATABASE_URL");
  } else {
    pglite = await PGlite.create();
    socketServer = new PGLiteSocketServer({ db: pglite, port: PG_PORT, host: "127.0.0.1" });
    await socketServer.start();
    process.env.DATABASE_URL = `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`;
  }

  process.env.NODE_ENV = "test";
  process.env.PUBLIC_ORIGIN = ORIGIN;
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
  process.env.IP_HASH_SECRET = "test-ip-secret-0123456789";
  process.env.UPLOAD_ROOT = path.join(workDir, "uploads");
  process.env.IMPORT_ROOT = path.join(workDir, "imports");
  process.env.BACKUP_ROOT = path.join(workDir, "backups");
  process.env.LOG_LEVEL = "silent";
  process.env.PG_POOL_MAX = String(POOL_MAX);

  const { loadConfig } = await import("../../src/config.js");
  const { createPool, installTypeParsers } = await import("../../src/db/index.js");
  const { runMigrations } = await import("../../src/db/migrator.js");
  const { buildApp } = await import("../../src/app.js");
  const { createAdminUser, findUserByUsername } = await import("../../src/modules/admin/users.js");

  installTypeParsers();
  const config = loadConfig();
  const pool = createPool(config);
  await runMigrations(pool, path.resolve(process.cwd(), "src/db/migrations"));
  await pool.end();

  app = await buildApp({ config });
  await app.listen({ host: "127.0.0.1", port: HTTP_PORT });

  const db = app.ctx.db;
  if (!(await findUserByUsername(db, "admin"))) {
    await createAdminUser(db, {
      username: "admin",
      password: PASSWORD,
      nickname: "站长",
      memoryKib: 8192
    });
  }
  cookie = await login();
});

after(async () => {
  if (app) await app.close();
  if (socketServer) await socketServer.stop();
  if (pglite) await pglite.close();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

// ------------------------------------------------- 默认就跑：凭据单次消费（顺序）

test("§8 发布 checkId 只能消费一次：重放同一 checkId 被拒", async () => {
  const image = await upload("once.png", "public");
  const created = await inject("POST", "/api/admin/articles/essays", {
    payload: {
      id: "it-once",
      title: "单次消费测试",
      body: `![图](asset:${image.id})\n\n正文内容足够长，用来触发发布流程。`
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const revision = created.data.data.revision;

  const check = await inject("POST", "/api/admin/articles/essays/it-once/publication-check", {
    payload: { action: "publish", baseRevision: revision }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));
  const checkId = check.data.data.checkId;

  const first = await inject("POST", "/api/admin/articles/essays/it-once/publish", {
    payload: { baseRevision: revision, checkId, confirmed: true }
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));

  const replay = await inject("POST", "/api/admin/articles/essays/it-once/publish", {
    payload: { baseRevision: revision, checkId, confirmed: true }
  });
  assert.equal(replay.status, 409, JSON.stringify(replay.data));
  assert.ok(
    ["CHECK_MISMATCH", "CHECK_EXPIRED", "REVISION_CONFLICT"].includes(replay.data.error.code),
    `重放应当被拒，实际 code=${replay.data.error.code}`
  );
});

// ------------------------------------------------- 真 PG16 才跑：真实竞争

test("§8 并发两个 refresh：恰好一个成功，另一个 INVALID_REFRESH_TOKEN", { skip: REAL_PG ? false : SKIP_REASON }, async () => {
  const sid = await login();
  const [a, b] = await Promise.all([
    inject("POST", "/api/admin/refresh-token", { payload: {}, cookie: sid }),
    inject("POST", "/api/admin/refresh-token", { payload: {}, cookie: sid })
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 401], JSON.stringify([a.data, b.data]));
  const failed = a.status === 401 ? a : b;
  assert.equal(failed.data.error.code, "INVALID_REFRESH_TOKEN");
  assert.equal(failed.setCookie, null, "失败的一侧不能下发新 Cookie");
});

test("§8 并发保存同一 revision：一个成功，一个 409 REVISION_CONFLICT", { skip: REAL_PG ? false : SKIP_REASON }, async () => {
  const created = await inject("POST", "/api/admin/articles/notes", {
    payload: { id: "it-race-save", title: "并发保存", body: "正文内容足够长，用来触发并发保存。" }
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const revision = created.data.data.revision;

  const payload = (title: string) => ({
    id: "it-race-save",
    title,
    body: "正文内容足够长，用来触发并发保存。",
    baseRevision: revision,
    saveMode: "manual"
  });
  const [a, b] = await Promise.all([
    inject("PUT", "/api/admin/articles/notes/it-race-save", { payload: payload("并发 A") }),
    inject("PUT", "/api/admin/articles/notes/it-race-save", { payload: payload("并发 B") })
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.data, b.data]));
  const conflict = a.status === 409 ? a : b;
  assert.equal(conflict.data.error.code, "REVISION_CONFLICT");
  assert.equal(typeof conflict.data.data.currentRevision, "number");

  const detail = await inject("GET", "/api/admin/articles/notes/it-race-save");
  assert.equal(detail.data.data.revision, revision + 1, "只应写入一次");
});

test("§8 并发发布同一 checkId：只发布一次", { skip: REAL_PG ? false : SKIP_REASON }, async () => {
  const image = await upload("race.png", "public");
  const created = await inject("POST", "/api/admin/articles/notes", {
    payload: {
      id: "it-race-publish",
      title: "并发发布",
      body: `![图](asset:${image.id})\n\n正文内容足够长，用来触发并发发布。`
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const revision = created.data.data.revision;

  const check = await inject("POST", "/api/admin/articles/notes/it-race-publish/publication-check", {
    payload: { action: "publish", baseRevision: revision }
  });
  assert.equal(check.status, 200, JSON.stringify(check.data));
  const checkId = check.data.data.checkId;

  const publish = () =>
    inject("POST", "/api/admin/articles/notes/it-race-publish/publish", {
      payload: { baseRevision: revision, checkId, confirmed: true }
    });
  const [a, b] = await Promise.all([publish(), publish()]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.data, b.data]));

  const detail = await inject("GET", "/api/admin/articles/notes/it-race-publish");
  assert.equal(detail.data.data.status, "published");
  assert.equal(detail.data.data.revision, revision + 1, "重复消费不能把 revision 推两次");
});

test("两篇文章并发首次发布同一私密附件时共享可用副本", { skip: REAL_PG ? false : SKIP_REASON }, async () => {
  const { id } = await upload("shared.png", "private");
  const publish = async (articleId: string) => {
    const base = "/api/admin/articles/notes";
    const article = await inject("POST", base, {
      payload: { id: articleId, title: articleId, body: "![共享](asset:" + id + ")" }
    });
    assert.equal(article.status, 201, JSON.stringify(article.data));
    const url = base + "/" + articleId;
    const scope = { baseRevision: article.data.data.revision, targetVisibility: "public" };
    const check = await inject("POST", url + "/publication-check", { payload: { ...scope, action: "publish" } });
    assert.equal(check.status, 200, JSON.stringify(check.data));
    return () => inject("POST", url + "/publish", {
      payload: {
        ...scope, checkId: check.data.data.checkId, confirmed: true,
        assetDecisions: [{ fileId: id, decision: "copy-public" }]
      }
    });
  };
  const actions = await Promise.all([publish("shared-image-a"), publish("shared-image-b")]);
  const responses = await Promise.all(actions.map(action => action()));
  for (const response of responses) assert.equal(response.status, 200, JSON.stringify(response.data));
  const refs = await app.ctx.db.selectFrom("file_references").select("target_id")
    .where("file_id", "=", id + "-pub").where("usage", "=", "published").orderBy("target_id").execute();
  assert.deepEqual(refs.map(ref => ref.target_id), ["shared-image-a", "shared-image-b"]);
  const image = await app.inject({ url: "/uploads/public/" + id + "-pub.png" });
  assert.equal(image.statusCode, 200);
  assert.deepEqual(image.rawPayload, await readFile(storedPath(app.ctx.config, "private", id + ".png")));
});

test("恢复跳过持锁的写入，备份释放后才清除回滚残留", { skip: REAL_PG ? false : SKIP_REASON }, async () => {
  const { db, config, pool } = app.ctx;
  const key = "interrupted.png";
  const target = storedPath(config, "public", key);
  const recover = () => runWithContext(app.ctx, () => recoverStorageIntents(db));
  const retry = () => runWithContext(app.ctx, () => retryStorageCleanups(db));
  await assert.rejects(db.transaction().execute(async trx => {
    await lockStoragePath(trx, "public", key);
    await commitStagedFile(config, await stageStoredFile(config, PNG), "public", key);
    assert.equal(await recover(), 0);
    assert.equal((await listStorageIntents(config)).length, 1);
    throw new Error("interrupted");
  }), /interrupted/);
  assert.equal(await recover(), 1);
  const backup = await pool.connect();
  try {
    await backup.query("begin");
    await backup.query("select pg_advisory_xact_lock(42797, 2)");
    assert.equal(await retry(), 0);
    assert.deepEqual(await readFile(target), PNG);
  } finally {
    await backup.query("rollback");
    backup.release();
  }
  assert.equal(await retry(), 1);
  await assert.rejects(readFile(target), { code: "ENOENT" });
  assert.equal(await retry(), 0);
});

// 完成状态先于 Worker 进程退出可见。等上一个任务实际释放名额后独占队列，
// 只重试获取名额，绝不重复执行测试操作。
async function withPausedQueue<T>(work: () => Promise<T>): Promise<T> {
  const config = app.ctx.config;
  const quota = config.maxConcurrentUploads;
  const deadline = Date.now() + 5000;
  config.maxConcurrentUploads = 1;
  try {
    for (;;) {
      let started = false;
      try {
        return await app.runFileTransfer(() => {
          started = true;
          return runWithContext(app.ctx, work);
        });
      } catch (error) {
        if (started || (error as { code?: string }).code !== "RATE_LIMITED" || Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
  } finally {
    config.maxConcurrentUploads = quota;
    app.wakeArchiveQueue();
  }
}

const jobsUrl = "/api/admin/archive-jobs/";

async function waitForJob(id: string, expected = "succeeded") {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { status, data } = await inject("GET", jobsUrl + id);
    assert.equal(status, 200);
    const job = data.data;
    if (!["queued", "running"].includes(job.status)) {
      assert.equal(job.status, expected, JSON.stringify(job.error));
      return job;
    }
    await delay(60);
  }
  assert.fail("任务未在预期时间内完成");
}

async function asyncPreview(filename: string, content: Uint8Array, expected = "succeeded") {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(content)]), filename);
  form.append("type", "notes");
  const response = await fetch("http://127.0.0.1:" + HTTP_PORT + "/api/admin/imports/preview", {
    method: "POST", headers: { origin: ORIGIN, cookie, prefer: "respond-async" }, body: form
  });
  const body = await response.json();
  assert.equal(response.status, 202, JSON.stringify(body));
  assert.equal(response.headers.get("preference-applied"), "respond-async");
  assert.equal(body.data.status, "queued");
  return waitForJob(body.data.jobId, expected);
}

test("异步预览、提交、导出及回灌保留正文，成品只能由所有者下载和释放", async () => {
  const text = "## 无元数据的文章\n\n可编辑的正文";
  const { result: preview } = await asyncPreview("普通文档.md", Buffer.from(text));
  assert.equal(preview.draft.body, text);
  assert.equal(preview.committable, true);
  const id = "测试.Job-A_1";
  const input = { draft: { ...preview.draft, title: "测试任务", id } };
  const commitUrl = "/api/admin/imports/" + preview.importId + "/commit";
  const response = await inject("POST", commitUrl, { asyncJob: true, payload: input });
  assert.equal(response.status, 202, JSON.stringify(response.data));
  const commit = await waitForJob(response.data.data.jobId);
  assert.equal(commit.result.articleId, id);
  assert.equal((await inject("POST", commitUrl, { asyncJob: true, payload: input })).status, 410);
  const url = "/api/admin/articles/notes/" + encodeURIComponent(id);
  const exported = await inject("POST", url + "/export", { payload: { source: "working" } });
  assert.equal(exported.status, 202);
  const job = await waitForJob(exported.data.data.jobId);
  const info = jobsUrl + job.jobId;
  assert.equal(job.result.filename, id + ".zip");
  const { createAdminUser } = await import("../../src/modules/admin/users.js");
  await createAdminUser(app.ctx.db, { username: "other", password: PASSWORD, nickname: "其他管理员", memoryKib: 8192 });
  const other = await inject("POST", "/api/admin/login", { payload: { username: "other", password: PASSWORD } });
  assert.ok(other.setCookie);
  for (const [method, path] of [["GET", info], ["GET", info + "/download"], ["DELETE", info]]) {
    assert.equal((await inject(method, path, { cookie: other.setCookie })).status, 404);
  }
  const download = await app.inject({ url: info + "/download", headers: { cookie } });
  assert.equal(download.statusCode, 200);
  assert.equal(download.rawPayload.byteLength, job.result.size);
  const reimport = await asyncPreview("回灌.zip", download.rawPayload);
  assert.equal(reimport.result.draft.body.trim(), text);
  assert.equal(reimport.result.draft.id, id);
  const cleared = await inject("DELETE", info);
  assert.equal(cleared.data.data.status, "cancelled");
  assert.equal((await inject("GET", info + "/download")).status, 404);
  const copy = await inject("POST", "/api/admin/imports/" + reimport.result.importId + "/commit", {
    asyncJob: true, payload: { draft: { title: "new-title", id: "", body: text } }
  });
  assert.equal((await waitForJob(copy.data.data.jobId)).result.articleId, "new-title");
});

test("异步更新排队期间删除并复用文章 ID，旧任务不能覆盖新工作稿", async () => {
  const base = "/api/admin/articles/notes";
  const id = "queued-recreated";
  const create = (title: string) => inject("POST", base, { payload: { id, title, body: title } });
  assert.equal((await create("首次创建")).status, 201);
  const { result: preview } = await asyncPreview("article.md", Buffer.from("旧文章的修改"));
  const url = "/api/admin/imports/" + preview.importId + "/commit";
  const update = () => inject("POST", url, {
    asyncJob: true,
    payload: { mode: "update", targetId: id, baseRevision: 1, draft: { ...preview.draft, title: "排队更新" } }
  });
  const jobId = await withPausedQueue(async () => {
    const job = await update();
    assert.equal(job.status, 202, JSON.stringify(job.data));
    const deleted = await app.inject({
      method: "DELETE", url: base + "/" + id, headers: { cookie, origin: ORIGIN, "if-match": "1" }
    });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.equal((await create("重建的文章")).status, 201);
    return job.data.data.jobId;
  });
  const failed = await waitForJob(jobId, "failed");
  assert.equal(failed.error.code, "REVISION_CONFLICT");
  const article = (await inject("GET", base + "/" + id)).data.data;
  assert.equal(article.title, "重建的文章");
  assert.equal(article.revision, 1);
  const retry = await update();
  assert.equal((await waitForJob(retry.data.data.jobId)).result.articleId, id);
});

test("异步导入失败保留错误码，坏包不可下载", async () => {
  const job = await asyncPreview("bad.zip", Buffer.from("not a zip"), "failed");
  assert.equal(job.result, null);
  assert.ok(["ENTRY_UNREADABLE", "UNSUPPORTED_TYPE"].includes(job.error.code), JSON.stringify(job.error));
  assert.equal((await inject("GET", jobsUrl + job.jobId + "/download")).status, 404);
});

test("租约超时后重新认领，取消和过期后仍在执行的旧任务无法提交", async () => {
  const { db } = app.ctx;
  const actor = { userId: (await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow()).id, ipHash: null };
  await withPausedQueue(async () => {
    const job = await enqueueArchive(db, actor, { kind: "export", id: "x", res: "notes", source: "working", revision: 1, createdAt: "" });
    const first = await claimArchive(db);
    assert.equal(first?.id, job.jobId);
    assert.equal(await renewLease(db, first!), true);
    assert.equal(await claimArchive(db), undefined);
    await db.updateTable("archive_jobs").set({ lease_until: new Date(0) }).where("id", "=", job.jobId).execute();
    const second = await claimArchive(db);
    assert.equal(second?.attempts, 2);
    assert.equal(await renewLease(db, first!), false);
    assert.notEqual(jobFile(first!), jobFile(second!));
    await assert.rejects(completeArchive(db, first!, {}), { code: "IMPORT_EXPIRED" });
    assert.equal((await cancelJob(db, actor, job.jobId)).status, "cancelled");
    await writeFile(jobFile(second!), "cancelled export");
    await assert.rejects(completeArchive(db, second!, {}), { code: "IMPORT_EXPIRED" });
    await failArchive(db, second!, new Error("cancelled"));
    await assert.rejects(readFile(jobFile(second!)), { code: "ENOENT" });
    await db.updateTable("archive_jobs").set({ expires_at: new Date(0) }).where("id", "=", job.jobId).execute();
    assert.equal(await cleanupArchiveJobs(db), 1);
    assert.equal(await cleanupArchiveJobs(db), 0);
  });
});
