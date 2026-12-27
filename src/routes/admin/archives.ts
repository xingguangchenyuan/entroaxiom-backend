import type { FastifyInstance } from "fastify";
import { errors } from "../../http/errors.js";
import { ok, okBinary } from "../../http/reply.js";
import { Input, pathId } from "../../http/validation.js";
import { archiveTarget, cancelJob, downloadExport, enqueueArchive, jobStatus, readJob } from "../../modules/imports/queue.js";
import { actorOf, contentRes } from "./shared.js";

export async function registerAdminArchiveRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { res: string; id: string } }>("/api/admin/articles/:res/:id/export", async (request, reply) => {
    const res = contentRes(request.params.res);
    const id = pathId(request.params.id, "文章 ID");
    const input = new Input(request.body);
    const source = input.oneOf("source", ["working", "published"], { default: "working" });
    input.finish();
    const { db } = app.ctx;
    const article = await archiveTarget(db, res, id);
    if (source === "published" && article.status !== "published") throw errors.notPublished();
    const job = await enqueueArchive(db, actorOf(request), {
      kind: "export", res, id, source: source === "published" ? "published" : "working",
      revision: article.revision, createdAt: article.created_at.toISOString()
    });
    app.wakeArchiveQueue();
    return ok(reply, job, 202);
  });

  const base = "/api/admin/archive-jobs/:id";
  app.get<{ Params: { id: string } }>(base, async (request, reply) => {
    const job = await readJob(app.ctx.db, actorOf(request), request.params.id);
    return ok(reply, jobStatus(job));
  });
  app.delete<{ Params: { id: string } }>(base, async (request, reply) => {
    return ok(reply, await cancelJob(app.ctx.db, actorOf(request), request.params.id));
  });
  app.get<{ Params: { id: string } }>(base + "/download", async (request, reply) => {
    return app.runFileTransfer(async () => {
      const file = await downloadExport(app.ctx.db, actorOf(request), request.params.id);
      return okBinary(reply, file);
    });
  });
}
