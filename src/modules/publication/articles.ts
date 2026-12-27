import type { Db } from "../../db/index.js";
import type { ContentRes } from "../../db/types.js";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { charCount, replaceAssetRefs } from "../../lib/markdown.js";
import {
  checkItem, consumeVisibilityCheck, createPublicationCheck, publishAssets,
  type CheckItem, type PublicationCheckInput, type PublicationTarget, type PublishInput, type VisibilityInput
} from "./workflow.js";
import { writeAudit, type Actor } from "../audit/write.js";
import { detailView, getArticleRow, insertVersion } from "../content/articles.js";
import { syncReferences } from "../assets/references.js";
import { withStorageTransaction } from "../assets/storage-transaction.js";

function articleTarget(row: Awaited<ReturnType<typeof getArticleRow>>): PublicationTarget {
  return {
    owner: row.resource_type,
    targetId: row.id,
    published: row.status === "published",
    assetSource: row.body
  };
}

export async function checkArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  input: PublicationCheckInput
) {
  const config = getContext().config;
  return db.transaction().execute(async trx => {
    const row = await getArticleRow(trx, res, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    const checks: CheckItem[] = [];

    if (!row.title.trim()) checks.push(checkItem("MISSING_TITLE", "error", "标题不能为空"));
    if (!row.body.trim()) checks.push(checkItem("EMPTY_BODY", "error", "正文不能为空"));
    if (!row.summary || !row.summary.trim()) {
      checks.push(checkItem("MISSING_SUMMARY", "warning", "还没有写摘要，列表页会显示不完整"));
    }
    const chars = charCount(row.body);
    if (chars > 0 && chars < config.shortBodyChars) {
      checks.push(
        checkItem("SHORT_BODY", "warning", `正文只有 ${chars} 个字符，可能还没写完`)
      );
    }
    return createPublicationCheck(trx, actor, articleTarget(row), input, checks);
  });
}

export async function publishArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  input: PublishInput
) {
  return withStorageTransaction(db, async (trx, cleanup) => {
    const row = await getArticleRow(trx, res, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    const { publicUrl, publishedFileIds } = await publishAssets(trx, actor, articleTarget(row), input, cleanup);
    const publicBody = replaceAssetRefs(row.body, publicUrl);

    const nextRevision = row.revision + 1;
    const publishedAt = new Date();
    const visibility = input.targetVisibility ?? row.visibility;

    await trx
      .insertInto("published_article_snapshots")
      .values({
        article_id: id,
        published_revision: nextRevision,
        public_title: row.title,
        public_summary: row.summary,
        public_body: publicBody,
        public_meta: JSON.stringify({
          category: row.category,
          tags: row.tags,
          date: row.date,
          updated: row.updated,
          mood: row.mood,
          place: row.place
        }),
        published_at: publishedAt
      })
      .onConflict(oc =>
        oc.column("article_id").doUpdateSet({
          published_revision: nextRevision,
          public_title: row.title,
          public_summary: row.summary,
          public_body: publicBody,
          public_meta: JSON.stringify({
            category: row.category,
            tags: row.tags,
            date: row.date,
            updated: row.updated,
            mood: row.mood,
            place: row.place
          }),
          published_at: publishedAt
        })
      )
      .execute();

    const updated = await trx
      .updateTable("articles")
      .set({
        status: "published",
        visibility,
        published_at: publishedAt,
        published_revision: nextRevision,
        published_content_revision: row.content_revision,
        revision: nextRevision,
        updated_at: publishedAt
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    // 发布本身也是一份可回溯的存档：撤回发布或改错了之后，历史里要能找回这次的正文。
    await insertVersion(trx, updated, "publish", actor.userId, { skipIfSame: true });

    await syncReferences(
      trx,
      { owner: res, targetId: id, usage: "published", version: nextRevision },
      publishedFileIds
    );

    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.publish",
      resourceType: res,
      resourceId: id,
      before: { status: row.status, revision: row.revision },
      after: { status: updated.status, revision: updated.revision, visibility },
      ipHash: actor.ipHash
    });

    return detailView(trx, updated);
  });
}

export async function changeArticleVisibility(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  input: VisibilityInput
) {
  return db.transaction().execute(async trx => {
    const row = await getArticleRow(trx, res, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    await consumeVisibilityCheck(trx, actor, articleTarget(row), input);

    const updated = await trx
      .updateTable("articles")
      .set({
        visibility: input.visibility,
        revision: row.revision + 1,
        updated_at: new Date()
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.visibility",
      resourceType: res,
      resourceId: id,
      before: { visibility: row.visibility, revision: row.revision },
      after: { visibility: updated.visibility, revision: updated.revision },
      ipHash: actor.ipHash
    });
    return detailView(trx, updated);
  });
}

export async function unpublishArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  baseRevision: number
) {
  return db.transaction().execute(async trx => {
    const row = await getArticleRow(trx, res, id, true);
    if (row.revision !== baseRevision) throw errors.revisionConflict(row.revision);
    if (row.status !== "published") throw errors.notPublished();

    const updated = await trx
      .updateTable("articles")
      .set({ status: "draft", revision: row.revision + 1, updated_at: new Date() })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await trx
      .deleteFrom("file_references")
      .where("owner", "=", res)
      .where("target_id", "=", id)
      .where("usage", "=", "published")
      .execute();

    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.unpublish",
      resourceType: res,
      resourceId: id,
      before: { status: row.status, revision: row.revision },
      after: { status: updated.status, revision: updated.revision },
      ipHash: actor.ipHash
    });
    return detailView(trx, updated);
  });
}
