import type { Db } from "../../db/index.js";
import { errors } from "../../http/errors.js";
import { coverAssetId, getShelfRow, shelfView } from "../shelf/service.js";
import { writeAudit, type Actor } from "../audit/write.js";
import { syncReferences } from "../assets/references.js";
import { withStorageTransaction } from "../assets/storage-transaction.js";
import {
  checkItem, consumeVisibilityCheck, createPublicationCheck, publishAssets,
  type CheckItem, type PublicationCheckInput, type PublicationTarget, type PublishInput, type VisibilityInput
} from "./workflow.js";

function shelfTarget(row: Awaited<ReturnType<typeof getShelfRow>>) {
  const assetId = coverAssetId(row.cover);
  return {
    owner: "shelf",
    targetId: row.id,
    published: row.publication_status === "published",
    assetSource: assetId ? [assetId] : []
  } satisfies PublicationTarget;
}

export async function checkShelfItem(
  db: Db,
  actor: Actor,
  id: string,
  input: PublicationCheckInput
) {
  return db.transaction().execute(async trx => {
    const row = await getShelfRow(trx, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    const checks: CheckItem[] = [];
    if (!row.title.trim()) checks.push(checkItem("MISSING_TITLE", "error", "标题不能为空"));
    if (!row.creator || !row.creator.trim()) {
      checks.push(checkItem("MISSING_CREATOR", "warning", "还没有填写作者 / 导演 / 音乐人"));
    }
    return createPublicationCheck(trx, actor, shelfTarget(row), input, checks);
  });
}

export async function publishShelfItem(
  db: Db,
  actor: Actor,
  id: string,
  input: PublishInput
) {
  return withStorageTransaction(db, async (trx, cleanup) => {
    const row = await getShelfRow(trx, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    const target = shelfTarget(row);
    const { publicUrl, publishedFileIds } = await publishAssets(trx, actor, target, input, cleanup);
    const [assetId] = target.assetSource;
    const coverUrl = assetId
      ? publicUrl(assetId)
      : /^https?:\/\//i.test(row.cover ?? "") ? row.cover : null;
    const nextRevision = row.revision + 1;
    const publishedAt = new Date();
    const visibility = input.targetVisibility ?? row.visibility;

    const snapshot = {
      kind: row.kind,
      title: row.title,
      creator: row.creator,
      year: row.year,
      rating: row.rating,
      status: row.status,
      date: row.date,
      tags: row.tags,
      quote: row.quote,
      review: row.review,
      cover: coverUrl,
      link: row.link,
      published_at: publishedAt,
      published_revision: nextRevision
    };
    await trx
      .insertInto("published_shelf_snapshots")
      .values({ id, ...snapshot })
      .onConflict(oc => oc.column("id").doUpdateSet(snapshot))
      .execute();

    const updated = await trx
      .updateTable("shelf_items")
      .set({
        publication_status: "published",
        visibility,
        published_cover: coverUrl,
        published_content_revision: row.content_revision,
        cover_visibility: assetId ? (coverUrl ? "public" : "private") : null,
        published_at: publishedAt,
        published_revision: nextRevision,
        revision: nextRevision,
        updated_at: publishedAt
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await syncReferences(
      trx,
      { owner: "shelf", targetId: id, usage: "published", version: nextRevision },
      publishedFileIds
    );
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.publish",
      resourceType: "shelf",
      resourceId: id,
      before: { publicationStatus: row.publication_status, revision: row.revision },
      after: { publicationStatus: updated.publication_status, revision: updated.revision },
      ipHash: actor.ipHash
    });
    return shelfView(trx, updated);
  });
}

export async function changeShelfVisibility(
  db: Db,
  actor: Actor,
  id: string,
  input: VisibilityInput
) {
  return db.transaction().execute(async trx => {
    const row = await getShelfRow(trx, id, true);
    if (row.revision !== input.baseRevision) throw errors.revisionConflict(row.revision);

    await consumeVisibilityCheck(trx, actor, shelfTarget(row), input);

    const updated = await trx
      .updateTable("shelf_items")
      .set({ visibility: input.visibility, revision: row.revision + 1, updated_at: new Date() })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.visibility",
      resourceType: "shelf",
      resourceId: id,
      before: { visibility: row.visibility },
      after: { visibility: updated.visibility },
      ipHash: actor.ipHash
    });
    return shelfView(trx, updated);
  });
}

export async function unpublishShelfItem(
  db: Db,
  actor: Actor,
  id: string,
  baseRevision: number
) {
  return db.transaction().execute(async trx => {
    const row = await getShelfRow(trx, id, true);
    if (row.revision !== baseRevision) throw errors.revisionConflict(row.revision);
    const updated = await trx
      .updateTable("shelf_items")
      .set({ publication_status: "draft", published_cover: null, revision: row.revision + 1, updated_at: new Date() })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx.deleteFrom("published_shelf_snapshots").where("id", "=", id).execute();
    await trx
      .deleteFrom("file_references")
      .where("owner", "=", "shelf")
      .where("target_id", "=", id)
      .where("usage", "=", "published")
      .execute();
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.unpublish",
      resourceType: "shelf",
      resourceId: id,
      ipHash: actor.ipHash
    });
    return shelfView(trx, updated);
  });
}
