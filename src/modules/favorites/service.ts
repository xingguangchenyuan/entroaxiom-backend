import { sql } from "kysely";
import type { Db, Executor } from "../../db/index.js";
import type { FavoriteRef, FavoriteType } from "../../contracts/public.generated.js";
import { errors } from "../../http/errors.js";
import { iso } from "../../http/serialize.js";

/** 收藏目标类型：四个公开资源族，与 member_favorites 的 check 约束一致。 */
export type { FavoriteType };

export const FAVORITE_TYPES: readonly FavoriteType[] = ["essay", "note", "shelf", "file"] as const;

/** counts 接口一次最多查 60 个 id：前端列表一次渲染不会更多，也避免被当聚合接口刷。 */
export const MAX_FAVORITE_COUNT_IDS = 60;

export type FavoriteItem = FavoriteRef;

export function isFavoriteType(value: string): value is FavoriteType {
  return (FAVORITE_TYPES as readonly string[]).includes(value);
}

/**
 * 收藏前必须确认目标真的存在且当前公开：
 * essay/note 看 articles 的 visibility + status，shelf 看 publication_status + visibility，
 * file 看 visibility 且未被软删除。不公开一律 404，不泄露「存在但私密」。
 */
export async function assertFavoriteTarget(
  exec: Executor,
  type: FavoriteType,
  id: string
): Promise<void> {
  if (type === "essay" || type === "note") {
    const row = await exec
      .selectFrom("articles")
      .select("id")
      .where("id", "=", id)
      .where("resource_type", "=", type === "essay" ? "essays" : "notes")
      .where("visibility", "=", "public")
      .where("status", "=", "published")
      .forShare()
      .executeTakeFirst();
    if (!row) throw errors.notFound("内容不存在或未公开");
    return;
  }

  if (type === "shelf") {
    const row = await exec
      .selectFrom("shelf_items")
      .select("id")
      .where("id", "=", id)
      .where("publication_status", "=", "published")
      .where("visibility", "=", "public")
      .forShare()
      .executeTakeFirst();
    if (!row) throw errors.notFound("收藏不存在或未公开");
    return;
  }

  const file = await exec
    .selectFrom("files")
    .select("id")
    .where("id", "=", id)
    .where("visibility", "=", "public")
    .where("status", "=", "ready")
    .where("deleted_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (!file) throw errors.notFound("文件不存在或未公开");
}

/**
 * 收藏：校验目标后写入，主键冲突即「已收藏」，仍返回 active:true。
 * 校验与写入在同一个事务里，避免刚通过校验目标就被撤回时留下悬空收藏。
 */
export async function addFavorite(
  db: Db,
  memberId: string,
  type: FavoriteType,
  id: string
): Promise<{ active: true }> {
  return db.transaction().execute(async trx => {
    await assertFavoriteTarget(trx, type, id);
    await trx
      .insertInto("member_favorites")
      .values({
        member_id: memberId,
        resource_type: type,
        resource_id: id,
        created_at: new Date()
      })
      .onConflict(oc => oc.columns(["member_id", "resource_type", "resource_id"]).doNothing())
      .execute();
    return { active: true as const };
  });
}

/** 取消收藏：收藏本来就不存在也返回 active:false，保证前端重试幂等。 */
export async function removeFavorite(
  db: Db,
  memberId: string,
  type: FavoriteType,
  id: string
): Promise<{ active: false }> {
  return db.transaction().execute(async trx => {
    await trx
      .deleteFrom("member_favorites")
      .where("member_id", "=", memberId)
      .where("resource_type", "=", type)
      .where("resource_id", "=", id)
      .execute();
    return { active: false as const };
  });
}

/** 我的收藏：新收藏在前；同一时刻写入的多条按类型与 id 稳定排序。 */
export async function listFavorites(db: Db, memberId: string): Promise<FavoriteItem[]> {
  const rows = await db
    .selectFrom("member_favorites as favorite")
    .leftJoin("articles as article", join => join
      .onRef("article.id", "=", "favorite.article_id")
      .on("article.visibility", "=", "public")
      .on("article.status", "=", "published"))
    .leftJoin("published_article_snapshots as publication", "publication.article_id", "article.id")
    .leftJoin("shelf_items as item", join => join
      .onRef("item.id", "=", "favorite.shelf_id")
      .on("item.visibility", "=", "public")
      .on("item.publication_status", "=", "published"))
    .leftJoin("published_shelf_snapshots as shelf", "shelf.id", "item.id")
    .leftJoin("files as file", join => join
      .onRef("file.id", "=", "favorite.file_id")
      .on("file.visibility", "=", "public")
      .on("file.status", "=", "ready")
      .on("file.deleted_at", "is", null))
    .select(["favorite.resource_type", "favorite.resource_id", "favorite.created_at"])
    .select([
      sql<string | null>`coalesce(publication.public_title, shelf.title, file.name)`.as("title"),
      sql<string | null>`coalesce(publication.public_meta ->> 'updated', publication.public_meta ->> 'date',
        shelf.date::text, (file.updated_at at time zone 'UTC')::date::text)`.as("date")
    ])
    .where("favorite.member_id", "=", memberId)
    .orderBy("favorite.created_at", "desc")
    .orderBy("favorite.resource_type", "asc")
    .orderBy("favorite.resource_id", "asc")
    .execute();
  return rows.map(row => ({
    type: row.resource_type,
    id: row.resource_id,
    createdAt: iso(row.created_at),
    summary: row.title === null ? null : { title: row.title, date: row.date }
  }));
}

/** 计数：请求里的每个 id 都会出现在结果里（没人收藏记 0），前端不用自己补零。 */
export async function favoriteCounts(
  db: Db,
  type: FavoriteType,
  ids: readonly string[]
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const id of ids) counts[id] = 0;
  if (ids.length === 0) return counts;

  const rows = await db
    .selectFrom("member_favorites")
    .select(["resource_id"])
    .select(sql<number>`count(*)`.as("total"))
    .where("resource_type", "=", type)
    .where("resource_id", "in", ids as string[])
    .groupBy("resource_id")
    .execute();

  for (const row of rows) {
    counts[row.resource_id] = Number(row.total);
  }
  return counts;
}
