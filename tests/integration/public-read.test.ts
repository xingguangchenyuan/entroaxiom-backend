import assert from "node:assert/strict";
import path from "node:path";
import test, { before, after } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import Fastify from "fastify";
import { loadConfig } from "../../src/config.js";
import { registerContext } from "../../src/context.js";
import { createPool, createDatabase } from "../../src/db/index.js";
import { runMigrations } from "../../src/db/migrator.js";
import { registerPublicRoutes } from "../../src/routes/public/index.js";
import { listGuestbook } from "../../src/modules/guestbook/service.js";

const app = Fastify();
const config = loadConfig({
  NODE_ENV: "test", DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5658/postgres", PG_POOL_MAX: "1"
});
const pool = createPool(config);
const db = createDatabase(pool);
let postgres: PGlite;
let socket: PGLiteSocketServer;

before(async () => {
  postgres = await PGlite.create();
  socket = new PGLiteSocketServer({ db: postgres, port: 5658, host: "127.0.0.1" });
  await socket.start();
  await runMigrations(pool, path.resolve("src/db/migrations"));
  registerContext(app, { config, db, pool, logger: app.log });
  await registerPublicRoutes(app);
  await pool.query(`
    insert into articles(id, resource_type, visibility, status, title)
    select 'essay-' || i, 'essays', 'public', 'published', 'working' from generate_series(1,5) i;
    insert into published_article_snapshots(article_id, published_revision, public_title, public_body, public_meta, published_at)
    select 'essay-' || i, 1, 'snapshot ' || i, 'full article', '{"tags":["shared"],"date":"2026-01-01"}',
           date '2026-01-01' + i from generate_series(1,4) i;
    insert into shelf_items(id, kind, title, visibility, publication_status) values ('s1', 'music', 'working', 'public', 'published');
    insert into published_shelf_snapshots(id, kind, title, status, tags, published_at, published_revision)
    values ('s1','book','public book','done',array['shared','extra'],now(),1);
    insert into files(id, name, size, kind, mime, storage_key, visibility) values
      ('f1','a',15,'other','text/plain','f1','public'), ('f2','b',12,'other','text/plain','f2','private');
  `);
});

after(async () => {
  await app.close();
  await db.destroy();
  await socket?.stop();
  await postgres?.close();
});

async function read(endpoint: string) {
  const response = await app.inject({ url: "/api/public/" + endpoint });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().data;
}

test("public lists keep their legacy array shape and paginate the same snapshots", async () => {
  const all = await read("essays");
  assert.deepEqual(all.map((item: { id: string }) => item.id), ["essay-4", "essay-3", "essay-2", "essay-1"]);
  assert.equal(all[0].title, "snapshot 4");
  assert.ok(!("body" in all[0]));
  assert.equal((await read("essays/essay-4")).body, "full article");
  for (const resource of ["essays", "notes", "shelf", "files"]) {
    const list = await read(resource);
    const page = await app.inject({ url: "/api/public/" + resource + "?page=2&limit=1" });
    assert.equal(page.headers["x-total-count"], String(list.length), page.body);
    assert.deepEqual(page.json().data, list.slice(1, 2));
    assert.deepEqual(await read(resource + "?offset=0&limit=1"), list.slice(0, 1));
  }
  assert.equal((await read("shelf/s1")).kind, "book");
  assert.equal((await read("shelf"))[0].title, "public book");
});

test("home is bounded, uses aggregate totals and needs no article body column", async () => {
  await pool.query("alter table published_article_snapshots rename public_body to omitted_body");
  try {
    assert.equal((await read("essays")).length, 4);
    const home = await read("home");
    assert.deepEqual(home.failed, []);
    assert.ok(!("entries" in home));
    assert.equal(home.stats.essays.count, 4);
    assert.equal(home.stats.notes.count, 0);
    assert.equal(home.latest.essays.length, 3);
    assert.equal(home.latest.essays[0].id, "essay-4");
    assert.equal(home.latest.shelf[0].title, "public book");
    assert.equal(home.tagCount, 2);
    assert.equal(home.totalBytes, 15);
    const index = await read("content-index");
    assert.deepEqual(index.failed, []);
    assert.equal(index.entries.length, 6);
  } finally {
    await pool.query("alter table published_article_snapshots rename omitted_body to public_body");
  }
});

test("a failed shelf leaves the other homepage and index categories available", async () => {
  await pool.query("alter table published_shelf_snapshots rename to offline_shelf");
  try {
    const home = await read("home");
    assert.deepEqual(home.failed, ["shelf"]);
    assert.equal(home.stats.shelf, undefined);
    assert.equal(home.stats.essays.count, 4);
    const index = await read("content-index");
    assert.deepEqual(index.failed, ["shelf"]);
    assert.equal(index.entries.length, 5);
  } finally {
    await pool.query("alter table offline_shelf rename to published_shelf_snapshots");
  }
});

test("working edits and rollbacks preserve the version; publication and visibility changes invalidate", async () => {
  const version = async () => Number((await read("content-version")).version);
  let previous = await version();
  await pool.query(`
    update articles set title = 'new draft', updated_at = now() where id = 'essay-1';
    update shelf_items set title = 'new draft' where id = 's1';
    begin; update files set visibility = 'private' where id = 'f1'; rollback;
  `);
  assert.equal(await version(), previous);
  assert.equal((await read("essays"))[0].id, "essay-4");
  assert.equal((await read("shelf/s1")).title, "public book");
  for (const statement of [
    "update published_article_snapshots set public_title = 'new' where article_id = 'essay-1'",
    "update articles set visibility = 'private' where id = 'essay-1'",
    "update articles set visibility = 'public' where id = 'essay-1'",
    "update published_shelf_snapshots set title = 'new' where id = 's1'",
    "update shelf_items set publication_status = 'draft' where id = 's1'",
    "update files set deleted_at = now() where id = 'f1'"
  ]) {
    await pool.query(statement);
    const current = await version();
    assert.ok(current > previous, statement);
    previous = current;
  }
});

test("joined guestbook replies preserve totals, message keywords and reply filters", async () => {
  await pool.query(`
    insert into guestbook(id, name, body, status) values
      ('g1','a','matched message','approved'), ('g2','b','other','approved'), ('g3','c','hidden','hidden');
    insert into guestbook_replies(guestbook_id, body) values ('g1', 'reply only');
  `);
  const list = await read("guestbook");
  assert.equal(list.total, 2);
  assert.equal(list.items.find((item: { id: string }) => item.id === "g1").reply.body, "reply only");
  const page = { page: 1, pageSize: 12, offset: 0 };
  assert.equal((await listGuestbook(db, { replied: true, keyword: "matched" }, page)).total, 1);
  assert.equal((await listGuestbook(db, { keyword: "reply only" }, page)).total, 0);
  assert.equal((await listGuestbook(db, { replied: false, status: "approved" }, page)).total, 1);
});
