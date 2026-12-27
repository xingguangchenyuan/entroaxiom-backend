import { sql } from "kysely";
import { pagedTotal, type Db, type Executor } from "../../db/index.js";
import { likePattern } from "../../lib/sql-like.js";
import type { ContentRes } from "../../db/types.js";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { dateOnly, iso, tagsOrNull } from "../../http/serialize.js";
import { charCount, extractAssetIds } from "../../lib/markdown.js";
import { toDateOnly } from "../../lib/time.js";
import { writeAudit, type Actor } from "../audit/write.js";
import { deleteSubjectChecks } from "../publication/checks.js";
import { articleAssets, deleteReferences, syncReferences } from "../assets/references.js";
import { writeDraft, type DraftFields } from "./drafts.js";

export type { DraftFields };

export interface ArticleFilters {
  keyword?: string;
  status?: string;
  visibility?: string;
  category?: string;
  tag?: string;
  hasUnpublishedChanges?: boolean;
}

export interface Paging {
  page: number;
  pageSize: number;
  offset: number;
}

const MAX_TITLE = 200;
const MAX_SUMMARY = 500;

type ArticleRow = Awaited<ReturnType<typeof selectArticle>>;

async function selectArticle(exec: Db, res: ContentRes, id: string, forUpdate: boolean) {
  let query = exec
    .selectFrom("articles")
    .selectAll()
    .where("id", "=", id)
    .where("resource_type", "=", res);
  if (forUpdate) query = query.forUpdate();
  return query.executeTakeFirst();
}

export async function getArticleRow(
  exec: Db,
  res: ContentRes,
  id: string,
  forUpdate = false
): Promise<NonNullable<ArticleRow>> {
  const row = await selectArticle(exec, res, id, forUpdate);
  if (!row) throw errors.notFound("内容不存在");
  return row;
}

type ArticleSummary = Omit<NonNullable<ArticleRow>, "body" | "created_by" | "revision">;

export function hasUnpublishedChanges(
  row: Pick<ArticleSummary, "status" | "content_revision" | "published_content_revision">
): boolean {
  return row.status !== "published" || row.published_content_revision !== row.content_revision;
}

function metaView(row: ArticleSummary) {
  const base = {
    title: row.title,
    summary: row.summary,
    category: row.category,
    tags: tagsOrNull(row.tags),
    date: dateOnly(row.date),
    updated: dateOnly(row.updated)
  };
  if (row.resource_type === "essays") {
    return { ...base, mood: row.mood, place: row.place };
  }
  return base;
}

export function draftView(row: NonNullable<ArticleRow>) {
  return { id: row.id, body: row.body, ...metaView(row) };
}

export function listItemView(row: ArticleSummary & { body_char_count: number }) {
  return {
    id: row.id,
    ...metaView(row),
    visibility: row.visibility,
    status: row.status,
    hasUnpublishedChanges: hasUnpublishedChanges(row),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    publishedAt: iso(row.published_at),
    publishedRevision: row.published_revision,
    charCount: row.body_char_count
  };
}

export async function detailView(exec: Db, row: NonNullable<ArticleRow>) {
  const assets = await articleAssets(exec, row.resource_type, row.id);
  return {
    ...draftView(row),
    visibility: row.visibility,
    status: row.status,
    hasUnpublishedChanges: hasUnpublishedChanges(row),
    revision: row.revision,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    publishedAt: iso(row.published_at),
    publishedRevision: row.published_revision,
    assets
  };
}

function validateDraft(input: DraftFields): void {
  if (charCount(input.title) > MAX_TITLE) {
    throw errors.validation([{ loc: ["body", "title"], msg: `标题最多 ${MAX_TITLE} 个字符` }]);
  }
  if (input.summary && charCount(input.summary) > MAX_SUMMARY) {
    throw errors.validation([{ loc: ["body", "summary"], msg: `摘要最多 ${MAX_SUMMARY} 个字符` }]);
  }
}

export async function listArticles(
  db: Db,
  res: ContentRes,
  filters: ArticleFilters,
  paging: Paging
) {
  let query = db
    .selectFrom("articles")
    .select([
      "id", "resource_type", "title", "summary", "category", "tags", "date", "updated", "mood", "place",
      "visibility", "status", "content_revision", "published_content_revision", "created_at", "updated_at", "published_at", "published_revision"
    ])
    .select(sql<number>`char_length(body)`.as("body_char_count"))
    .select(sql<string>`count(*) over ()`.as("total_count"))
    .where("resource_type", "=", res);

  const keyword = filters.keyword?.trim();
  if (keyword) {
    const like = likePattern(keyword);
    query = query.where(eb =>
      eb.or([eb("title", "ilike", like), eb("summary", "ilike", like), eb("id", "ilike", like)])
    );
  }
  if (filters.status === "draft" || filters.status === "published") {
    query = query.where("status", "=", filters.status);
  }
  if (filters.visibility === "public" || filters.visibility === "private") {
    query = query.where("visibility", "=", filters.visibility);
  }
  if (filters.category) query = query.where("category", "=", filters.category);
  if (filters.tag) query = query.where(sql<boolean>`${filters.tag} = any(tags)`);
  if (filters.hasUnpublishedChanges === true) {
    query = query.where(eb =>
      eb.or([
        eb("status", "=", "draft"),
        eb("published_content_revision", "is", null),
        eb("published_content_revision", "!=", eb.ref("content_revision"))
      ])
    );
  } else if (filters.hasUnpublishedChanges === false) {
    query = query.where("status", "=", "published").whereRef("published_content_revision", "=", "content_revision");
  }

  const rows = await query
    .orderBy("updated_at", "desc")
    .limit(paging.pageSize)
    .offset(paging.offset)
    .execute();

  const total = await pagedTotal(rows as Array<{ total_count: string }>, () =>
    query.orderBy("updated_at", "desc").limit(1).execute()
  );
  return { items: rows.map(listItemView), total };
}

export async function createArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  input: DraftFields,
  id: string
) {
  validateDraft(input);
  return db.transaction().execute(async trx => {
    const today = toDateOnly(new Date());
    const { row } = await writeDraft(trx, res, id, {
      ...input, date: input.date ?? today, updated: input.updated ?? today
    }, { createdBy: actor.userId });
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.create",
      resourceType: res,
      resourceId: id,
      after: { title: row.title, revision: row.revision },
      ipHash: actor.ipHash
    });
    return detailView(trx, row);
  });
}

export async function saveArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  input: DraftFields & { baseRevision: number; saveMode: "auto" | "manual" }
) {
  validateDraft(input);
  return db.transaction().execute(async trx => {
    const current = await getArticleRow(trx, res, id, true);
    if (current.revision !== input.baseRevision) {
      throw errors.revisionConflict(current.revision);
    }
    const { row } = await writeDraft(trx, res, id, input, { baseRevision: current.revision });
    if (input.saveMode === "manual") {
      await insertVersion(trx, row, "manual", actor.userId);
    }
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: input.saveMode === "manual" ? "article.save" : "article.autosave",
      resourceType: res,
      resourceId: id,
      before: { title: current.title, revision: current.revision },
      after: { title: row.title, revision: row.revision },
      ipHash: actor.ipHash
    });
    return detailView(trx, row);
  });
}

export async function deleteArticle(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  baseRevision: number
): Promise<{ deleted: true }> {
  return db.transaction().execute(async trx => {
    const current = await getArticleRow(trx, res, id, true);
    if (current.revision !== baseRevision) throw errors.revisionConflict(current.revision);

    await deleteSubjectChecks(trx, "article", id);
    await deleteReferences(trx, res, id);
    await trx.deleteFrom("article_versions").where("article_id", "=", id).execute();
    await trx.deleteFrom("published_article_snapshots").where("article_id", "=", id).execute();
    await trx.deleteFrom("articles").where("id", "=", id).execute();
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.delete",
      resourceType: res,
      resourceId: id,
      before: { title: current.title, revision: current.revision },
      ipHash: actor.ipHash
    });
    return { deleted: true as const };
  });
}

export async function insertVersion(
  exec: Db,
  row: NonNullable<ArticleRow>,
  source: "manual" | "publish" | "import" | "restore",
  createdBy: string | null,
  options: { skipIfSame?: boolean } = {}
): Promise<number> {
  const current = await exec
    .selectFrom("article_versions")
    .selectAll()
    .where("article_id", "=", row.id)
    .orderBy("version", "desc")
    .limit(1)
    .executeTakeFirst();
  const nextVersion = Number(current?.version ?? 0) + 1;

  // 同一个动作连点两次（比如「更新发布」点重了）不该在历史里留下两条一模一样的版本；
  // 但「手动保存」之后紧接着发布仍要各留一份，所以来源也要相同才算重复。
  if (
    options.skipIfSame &&
    current &&
    current.source === source &&
    current.title === row.title &&
    current.body === row.body &&
    current.summary === row.summary &&
    current.category === row.category &&
    JSON.stringify(current.tags) === JSON.stringify(row.tags) &&
    current.date === row.date &&
    current.updated === row.updated &&
    current.mood === row.mood &&
    current.place === row.place
  ) {
    return current.version;
  }

  await exec
    .insertInto("article_versions")
    .values({
      article_id: row.id,
      version: nextVersion,
      source,
      title: row.title,
      body: row.body,
      summary: row.summary,
      category: row.category,
      tags: row.tags,
      date: row.date,
      updated: row.updated,
      mood: row.mood,
      place: row.place,
      size: charCount(row.body),
      created_by: createdBy,
      created_at: new Date()
    })
    .execute();

  await syncReferences(
    exec,
    { owner: row.resource_type, targetId: row.id, usage: "version", version: nextVersion },
    extractAssetIds(row.body)
  );

  await pruneArticleVersions(exec, getContext().config.versionRetention, row.id);
  return nextVersion;
}

/** 保存时只处理当前文章。维护任务也能在调低保留数量后批量回收旧版本和对应的文件引用。 */
export async function pruneArticleVersions(exec: Executor, retention: number, articleId?: string): Promise<number> {
  const filter = articleId ? sql`where article_id = ${articleId}` : sql``;
  const result = await sql<{ removed: number }>`
    with ranked as (
      select id, row_number() over (partition by article_id order by version desc) as position
      from article_versions ${filter}
    ), removed as (
      delete from article_versions as v using ranked
      where v.id = ranked.id and ranked.position > ${retention}
      returning v.article_id, v.version
    ), removed_refs as (
      delete from file_references as ref using removed, articles as a
      where ref.usage = 'version' and ref.target_id = removed.article_id
        and ref.target_version = removed.version and a.id = removed.article_id
        and ref.owner = a.resource_type
    )
    select count(*)::int as removed from removed
  `.execute(exec);
  return result.rows[0].removed;
}

export async function listVersions(
  db: Db,
  res: ContentRes,
  id: string,
  paging: Paging
) {
  await getArticleRow(db, res, id);
  const rows = await db
    .selectFrom("article_versions")
    .select(["version", "source", "title", "summary", "size", "created_at"])
    .where("article_id", "=", id)
    .orderBy("version", "desc")
    .limit(paging.pageSize)
    .offset(paging.offset)
    .execute();
  return rows.map(row => ({
    versionId: String(row.version),
    version: row.version,
    source: row.source,
    createdAt: iso(row.created_at),
    title: row.title,
    summary: row.summary,
    size: row.size === null ? null : Number(row.size)
  }));
}

function parseVersionId(versionId: string): number {
  const parsed = Number.parseInt(versionId, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== versionId.trim()) {
    throw errors.validation([{ loc: ["path", "versionId"], msg: "版本号不合法" }]);
  }
  return parsed;
}

export async function getVersion(
  db: Db,
  res: ContentRes,
  id: string,
  versionId: string
) {
  const row = await getArticleRow(db, res, id);
  const version = parseVersionId(versionId);
  const found = await db
    .selectFrom("article_versions")
    .selectAll()
    .where("article_id", "=", id)
    .where("version", "=", version)
    .executeTakeFirst();
  if (!found) throw errors.notFound("版本不存在");
  const base = {
    versionId: String(found.version),
    version: found.version,
    source: found.source,
    createdAt: iso(found.created_at),
    title: found.title,
    summary: found.summary,
    category: found.category,
    tags: tagsOrNull(found.tags),
    date: dateOnly(found.date),
    updated: dateOnly(found.updated),
    body: found.body
  };
  if (row.resource_type === "essays") {
    return { ...base, mood: found.mood, place: found.place };
  }
  return base;
}

export async function restoreVersion(
  db: Db,
  actor: Actor,
  res: ContentRes,
  id: string,
  versionId: string,
  baseRevision: number
) {
  return db.transaction().execute(async trx => {
    const current = await getArticleRow(trx, res, id, true);
    if (current.revision !== baseRevision) throw errors.revisionConflict(current.revision);

    const version = parseVersionId(versionId);
    const found = await trx
      .selectFrom("article_versions")
      .selectAll()
      .where("article_id", "=", id)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!found) throw errors.notFound("版本不存在");

    const preserved = await insertVersion(trx, current, "restore", actor.userId);
    const { row } = await writeDraft(trx, res, id, found, { baseRevision: current.revision });
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "article.restore",
      resourceType: res,
      resourceId: id,
      before: { revision: current.revision },
      after: { revision: row.revision, restoredFrom: version },
      ipHash: actor.ipHash
    });
    return { article: await detailView(trx, row), preservedVersion: String(preserved) };
  });
}

export async function getPublishedView(
  db: Db,
  res: ContentRes,
  id: string
) {
  const row = await getArticleRow(db, res, id);
  if (row.status !== "published") throw errors.notPublished();
  const snapshot = await db
    .selectFrom("published_article_snapshots")
    .selectAll()
    .where("article_id", "=", id)
    .executeTakeFirst();
  if (!snapshot) throw errors.notPublished();

  const meta = (snapshot.public_meta ?? {}) as Record<string, unknown>;
  const assets = await articleAssets(db, res, id);
  const base = {
    id: row.id,
    title: snapshot.public_title,
    summary: snapshot.public_summary,
    category: (meta.category as string | null) ?? null,
    tags: (meta.tags as string[] | null) ?? null,
    date: (meta.date as string | null) ?? null,
    updated: (meta.updated as string | null) ?? null,
    body: snapshot.public_body,
    visibility: row.visibility,
    publishedAt: iso(snapshot.published_at),
    publishedRevision: snapshot.published_revision,
    assets
  };
  if (res === "essays") {
    return { ...base, mood: (meta.mood as string | null) ?? null, place: (meta.place as string | null) ?? null };
  }
  return base;
}

export type { ArticleRow };

