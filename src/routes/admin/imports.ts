import type { FastifyInstance } from "fastify";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { ok } from "../../http/reply.js";
import { fieldValue, withMultipart } from "../../http/multipart.js";
import { Input, pathId } from "../../http/validation.js";
import type { ContentRes } from "../../db/types.js";
import { archiveTarget, enqueueArchive } from "../../modules/imports/queue.js";
import {
  cleanupExpiredImports,
  commitImport,
  createPreview,
  discardImport,
  importUpdateTarget,
  loadOwnedImport,
  selectCandidate,
  type CommitInput
} from "../../modules/imports/import.js";
import { actorOf } from "./shared.js";

function importType(value: string | null): ContentRes {
  if (value === "notes" || value === "essays") return value;
  throw errors.validation([{ loc: ["body", "type"], msg: "导入类型必须是 notes 或 essays" }]);
}

export async function registerAdminImportRoutes(app: FastifyInstance): Promise<void> {
  const db = () => getContext().db;

  app.post("/api/admin/imports/preview", async (request, reply) => {
    const preview = await withMultipart(request, "import", async payload => {
      const file = payload.file;
      if (!file) {
        throw errors.validation([{ loc: ["body", "file"], msg: "请选择要导入的 .md 或 .zip 文件" }]);
      }
      // type 在这里严格校验：缺失或非法都报验证错误，绝不猜默认值。
      const res = importType(fieldValue(payload, "type"));
      if (request.headers.prefer === "respond-async") {
        return enqueueArchive(db(), actorOf(request), { kind: "preview", filename: file.filename, res }, file.data);
      }

      return createPreview(db(), actorOf(request), {
        data: file.data,
        filename: file.filename,
        res
      });
    });
    if ("jobId" in preview) {
      app.wakeArchiveQueue();
      return ok(reply.header("Preference-Applied", "respond-async"), preview, 202);
    }
    return ok(reply, preview, 201);
  });

  app.post<{ Params: { importId: string } }>("/api/admin/imports/:importId/select", async (request, reply) => {
    const importId = pathId(request.params.importId, "导入 ID");
    const input = new Input(request.body);
    const target = input.str("path", { required: true, max: 500, label: "文件路径" });
    input.finish();
    return ok(reply, await selectCandidate(db(), actorOf(request), importId, target ?? ""));
  });

  app.post<{ Params: { importId: string } }>("/api/admin/imports/:importId/commit", async (request, reply) => {
    const config = getContext().config;
    const importId = pathId(request.params.importId, "导入 ID");
    const input = new Input(request.body);
    const mode = input.oneOf("mode", ["create", "update"], { default: "create", label: "模式" });
    const targetId = input.str("targetId", { max: 80, label: "目标 ID" });
    const baseRevision = input.int("baseRevision", { min: 1, label: "baseRevision" });

    const draftInput = input.nested("draft", true);
    let draft: CommitInput["draft"] | null = null;
    if (draftInput) {
      const id = draftInput.str("id", { max: 80, label: "ID" });
      const title = draftInput.str("title", { required: true, max: 200, label: "标题" });
      const body = draftInput.str("body", { required: true, max: config.maxBodyBytes, label: "正文" });
      const summary = draftInput.str("summary", { max: 500, label: "摘要" });
      const category = draftInput.str("category", { max: 40, label: "分类" });
      const tags = draftInput.strArray("tags", { maxItems: 20, maxLength: 30, label: "标签" });
      const date = draftInput.dateOnly("date", { label: "写作日期" });
      const updated = draftInput.dateOnly("updated", { label: "更新日期" });
      const mood = draftInput.str("mood", { max: 40, label: "心情" });
      const place = draftInput.str("place", { max: 60, label: "地点" });
      draftInput.finish();
      input.child(draftInput);
      draft = {
        // 省略时沿用包内 ID，显式清空时才按新标题生成。
        id: id ?? (typeof draftInput.raw("id") === "string" ? "" : undefined),
        title: title ?? "",
        body: body ?? "",
        summary,
        category,
        tags: tags && tags.length > 0 ? tags : null,
        date,
        updated,
        mood,
        place
      };
    }

    const includeUnreferencedPaths = input.strArray("includeUnreferencedPaths", {
      maxItems: 200,
      maxLength: 500,
      label: "附带资源"
    });
    input.finish();

    if (!draft) throw errors.validation([{ loc: ["body", "draft"], msg: "缺少草稿内容" }]);

    const payload: CommitInput = {
      mode: mode === "update" ? "update" : "create",
      targetId: targetId ?? undefined,
      baseRevision: baseRevision ?? undefined,
      draft,
      includeUnreferencedPaths: includeUnreferencedPaths ?? []
    };
    const actor = actorOf(request);
    if (request.headers.prefer === "respond-async") {
      const preview = await loadOwnedImport(db(), importId, actor);
      let targetCreatedAt: string | null = null;
      if (payload.mode === "update") {
        const update = importUpdateTarget(payload);
        const target = await archiveTarget(db(), preview.resource_type, update.targetId);
        if (target.revision !== update.baseRevision) throw errors.revisionConflict(target.revision);
        targetCreatedAt = target.created_at.toISOString();
      }
      const job = await enqueueArchive(db(), actor, {
        kind: "commit", importId, selectedPath: preview.selected_path, targetCreatedAt, input: payload
      });
      app.wakeArchiveQueue();
      return ok(reply.header("Preference-Applied", "respond-async"), job, 202);
    }
    const result = await app.runFileTransfer(() => commitImport(db(), actor, importId, payload));
    return ok(reply, result);
  });

  app.delete<{ Params: { importId: string } }>("/api/admin/imports/:importId", async (request, reply) => {
    const importId = pathId(request.params.importId, "导入 ID");
    await discardImport(db(), actorOf(request), importId);
    return ok(reply, { deleted: true as const });
  });

  app.post("/api/admin/imports/cleanup", async (request, reply) => {
    const removed = await cleanupExpiredImports(db());
    return ok(reply, { removed });
  });
}
