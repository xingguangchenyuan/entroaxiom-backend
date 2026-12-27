import type { FastifyInstance } from "fastify";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { ok } from "../../http/reply.js";
import { Input, pathId } from "../../http/validation.js";
import { contentFingerprint } from "../../lib/crypto.js";
import type { Db } from "../../db/index.js";
import { PUBLIC_API } from "../../contracts/public.generated.js";
import {
  countPublicArticles, countPublicFiles, countPublicShelf,
  getPublicArticle, getPublicContentIndex, getPublicContentVersion, getPublicFile, getPublicHome, getPublicShelf,
  listPublicArticles, listPublicFiles, listPublicShelf, type PublicPageRequest
} from "../../modules/public/read.js";
import { publicGuestbookPage, submitGuestMessage } from "../../modules/guestbook/service.js";

const SIGILS = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn"] as const;
const PAGE_SIZE_MAX = 100;

function integerQuery(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

interface PageQuery {
  page?: string;
  limit?: string;
  offset?: string;
}

function pageFrom(query: PageQuery): PublicPageRequest | undefined {
  if (query.page === undefined && query.limit === undefined && query.offset === undefined) return undefined;
  const limit = integerQuery(query.limit, 24, 1, PAGE_SIZE_MAX);
  const offset = query.offset === undefined
    ? (integerQuery(query.page, 1, 1, 100000) - 1) * limit
    : integerQuery(query.offset, 0, 0, 10000000);
  return { offset, limit };
}

export async function registerPublicRoutes(app: FastifyInstance): Promise<void> {
  const guestbookLimiter = app.limiters.guestbook;
  const db = () => getContext().db;

  app.get(PUBLIC_API.contentVersion, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return ok(reply, { version: await getPublicContentVersion(db()) });
  });
  app.get(PUBLIC_API.contentIndex, async (_request, reply) => ok(reply, await getPublicContentIndex(db())));
  app.get(PUBLIC_API.home, async (_request, reply) => ok(reply, await getPublicHome(db())));

  function registerList<T>(
    url: string,
    list: (db: Db, page?: PublicPageRequest) => Promise<T[]>,
    count: (db: Db) => Promise<number>
  ) {
    app.get<{ Querystring: PageQuery }>(url, async (request, reply) => {
      const page = pageFrom(request.query);
      if (!page) return ok(reply, await list(db()));
      // The total and requested slice must refer to the same set of published rows.
      const result = await db().transaction().setIsolationLevel("repeatable read").execute(async trx => ({
        items: await list(trx, page),
        total: await count(trx)
      }));
      reply.header("X-Total-Count", String(result.total));
      return ok(reply, result.items);
    });
  }

  for (const res of ["notes", "essays"] as const) {
    registerList(PUBLIC_API[res], (db, page) => listPublicArticles(db, res, page), db => countPublicArticles(db, res));
    app.get<{ Params: { id: string } }>(PUBLIC_API[res] + "/:id", async (request, reply) => {
      const id = pathId(request.params.id, "内容 ID");
      return ok(reply, await getPublicArticle(db(), res, id));
    });
  }

  registerList(PUBLIC_API.files, listPublicFiles, countPublicFiles);
  app.get<{ Params: { id: string } }>(PUBLIC_API.files + "/:id", async (request, reply) => {
    const id = pathId(request.params.id, "文件 ID");
    return ok(reply, await getPublicFile(db(), id));
  });

  registerList(PUBLIC_API.shelf, listPublicShelf, countPublicShelf);
  app.get<{ Params: { id: string } }>(PUBLIC_API.shelf + "/:id", async (request, reply) => {
    const id = pathId(request.params.id, "条目 ID");
    return ok(reply, await getPublicShelf(db(), id));
  });

  app.get<{ Querystring: { offset?: string; limit?: string } }>(
    PUBLIC_API.guestbook,
    async (request, reply) => {
      const offset = integerQuery(request.query.offset, 0, 0, 100000);
      const limit = integerQuery(request.query.limit, 12, 1, 50);
      return ok(reply, await publicGuestbookPage(db(), offset, limit));
    }
  );

  app.post(PUBLIC_API.guestbook, async (request, reply) => {
    const marker = request.headers["x-requested-with"];
    if (typeof marker !== "string" || marker !== "entroaxiom") {
      throw errors.forbidden("缺少 X-Requested-With: entroaxiom 请求头");
    }

    const input = new Input(request.body);
    const name = input.str("name", { required: true, max: 24, label: "称呼" });
    const body = input.str("body", { required: true, min: 2, max: 500, label: "留言" });
    const email = input.str("email", { max: 120, label: "邮箱" });
    const site = input.httpUrl("site", { max: 200, label: "网址" });
    const sigil = input.oneOf("sigil", SIGILS, { label: "印记" });
    input.finish();

    const ip = request.ip;
    const shortLimit = guestbookLimiter.check(`short:${ip}`, 5, 10 * 60_000);
    if (!shortLimit.allowed) {
      throw errors.rateLimited("留言太频繁了，请稍后再试", shortLimit.retryAfterSeconds);
    }
    const dayLimit = guestbookLimiter.check(`day:${ip}`, 30, 24 * 60 * 60_000);
    if (!dayLimit.allowed) {
      throw errors.rateLimited("今天留言次数已达上限", dayLimit.retryAfterSeconds);
    }
    const duplicate = guestbookLimiter.check(
      `dup:${ip}:${contentFingerprint([name ?? "", body ?? ""])}`,
      1,
      10 * 60_000
    );
    if (!duplicate.allowed) {
      throw errors.rateLimited("相同的留言刚刚提交过", duplicate.retryAfterSeconds);
    }

    guestbookLimiter.record(`short:${ip}`);
    guestbookLimiter.record(`day:${ip}`);
    guestbookLimiter.record(`dup:${ip}:${contentFingerprint([name ?? "", body ?? ""])}`);

    const receipt = await submitGuestMessage(
      db(),
      { name: name ?? "", email, site, body: body ?? "", sigil },
      ip
    );
    return ok(reply, receipt, 201);
  });
}
