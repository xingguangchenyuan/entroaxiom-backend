import type { Executor } from "../../db/index.js";
import type { ContentRes } from "../../db/types.js";
import { errors } from "../../http/errors.js";
import { extractAssetIds } from "../../lib/markdown.js";
import { syncReferences } from "../assets/references.js";

export interface DraftFields {
  title: string;
  body: string;
  summary: string | null;
  category: string | null;
  tags: string[] | null;
  date: string | null;
  updated: string | null;
  mood: string | null;
  place: string | null;
}

export type DraftWrite = { createdBy: string | null } | { baseRevision: number };

/** 编辑、导入和恢复共用同一工作稿写入路径。调用方在同一事务中处理相应的历史版本和审计。 */
export async function writeDraft(
  trx: Executor,
  res: ContentRes,
  id: string,
  input: DraftFields,
  action: DraftWrite
) {
  const now = new Date();
  // 显式挑选工作稿字段，避免把历史行、版本号或导入参数写进文章。
  const fields = {
    title: input.title,
    body: input.body,
    summary: input.summary,
    category: input.category,
    tags: input.tags,
    date: input.date,
    updated: input.updated,
    mood: res === "essays" ? input.mood : null,
    place: res === "essays" ? input.place : null,
    updated_at: now
  };
  let row;
  if ("createdBy" in action) {
    row = await trx.insertInto("articles")
      .values({
        ...fields, id, resource_type: res, created_by: action.createdBy, created_at: now,
        visibility: "private", status: "draft", revision: 1
      })
      .onConflict(oc => oc.column("id").doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!row) throw errors.duplicateId();
  } else {
    row = await trx.updateTable("articles")
      .set({ ...fields, revision: action.baseRevision + 1 })
      .where("id", "=", id)
      .where("resource_type", "=", res)
      .where("revision", "=", action.baseRevision)
      .returningAll()
      .executeTakeFirst();
    if (!row) throw errors.revisionConflict(action.baseRevision);
  }

  const references = extractAssetIds(row.body);
  await syncReferences(trx, { owner: res, targetId: id, usage: "working" }, references);
  return { row, linkedAssets: references.length };
}
