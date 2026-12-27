import { sql, type InferResult } from "kysely";
import type { Db } from "../../db/index.js";
import type { ContentRes } from "../../db/types.js";
import type {
  ContentIndex, ContentType, HomeData, IndexEntry, PublicStat, WireContent, WireFile, WireShelf
} from "../../contracts/public.generated.js";
import { errors } from "../../http/errors.js";
import { dateOnly, iso, numberOrNull, publicUrlFor, tagsOrNull } from "../../http/serialize.js";

export interface PublicPageRequest {
  offset: number;
  limit: number;
}

function publishedArticles(db: Db, res: ContentRes) {
  return db.selectFrom("articles as a")
    .innerJoin("published_article_snapshots as s", "s.article_id", "a.id")
    .where("a.resource_type", "=", res)
    .where("a.visibility", "=", "public")
    .where("a.status", "=", "published");
}

function articleMetadata(db: Db, res: ContentRes) {
  return publishedArticles(db, res).select(["a.id", "s.public_title", "s.public_summary", "s.public_meta"]);
}

type ArticleMetadata = InferResult<ReturnType<typeof articleMetadata>>[number];

function publicArticleView(res: ContentRes, row: ArticleMetadata): WireContent {
  const meta = (row.public_meta ?? {}) as Partial<WireContent>;
  const base = {
    id: row.id,
    title: row.public_title,
    summary: row.public_summary,
    category: meta.category ?? null,
    tags: tagsOrNull(meta.tags),
    date: meta.date ?? null,
    updated: meta.updated ?? null
  };
  return res === "essays" ? { ...base, mood: meta.mood ?? null, place: meta.place ?? null } : base;
}

export async function countPublicArticles(db: Db, res: ContentRes): Promise<number> {
  const row = await publishedArticles(db, res).select(db.fn.countAll().as("count")).executeTakeFirstOrThrow();
  return Number(row.count);
}

/** Only a detail request selects the public body. Editing a draft cannot reorder this list. */
export async function listPublicArticles(db: Db, res: ContentRes, page?: PublicPageRequest): Promise<WireContent[]> {
  let query = articleMetadata(db, res).orderBy("s.published_at", "desc").orderBy("a.id", "asc");
  if (page) query = query.limit(page.limit).offset(page.offset);
  const rows = await query.execute();
  return rows.map(row => publicArticleView(res, row));
}

export async function getPublicArticle(db: Db, res: ContentRes, id: string): Promise<WireContent> {
  const row = await articleMetadata(db, res).select("s.public_body").where("a.id", "=", id).executeTakeFirst();
  if (!row) throw errors.notFound("内容不存在");
  return { ...publicArticleView(res, row), body: row.public_body };
}

function publicFiles(db: Db) {
  return db.selectFrom("files")
    .where("visibility", "=", "public")
    .where("status", "=", "ready")
    .where("deleted_at", "is", null);
}

function fileMetadata(db: Db) {
  return publicFiles(db).select(["id", "name", "ext", "kind", "size", "mime", "description", "updated_at", "status"]);
}

type FileMetadata = InferResult<ReturnType<typeof fileMetadata>>[number];

function publicFileView(row: FileMetadata): WireFile {
  const src = publicUrlFor(row);
  return {
    id: row.id,
    name: row.name,
    ext: row.ext,
    kind: row.kind,
    size: Number(row.size),
    updatedAt: iso(row.updated_at),
    src,
    description: row.description,
    publicUrl: src,
    publicSrc: src,
    mime: row.mime,
    visible: true,
    status: row.status
  };
}

export async function listPublicFiles(db: Db, page?: PublicPageRequest): Promise<WireFile[]> {
  let query = fileMetadata(db).orderBy("updated_at", "desc").orderBy("id", "asc");
  if (page) query = query.limit(page.limit).offset(page.offset);
  return (await query.execute()).map(publicFileView);
}

export async function countPublicFiles(db: Db): Promise<number> {
  const row = await publicFiles(db).select(db.fn.countAll().as("count")).executeTakeFirstOrThrow();
  return Number(row.count);
}

export async function getPublicFile(db: Db, id: string): Promise<WireFile> {
  const row = await fileMetadata(db).where("id", "=", id).executeTakeFirst();
  if (!row) throw errors.notFound("文件不存在或未公开");
  return publicFileView(row);
}

function publishedShelf(db: Db) {
  return db.selectFrom("shelf_items as item")
    .innerJoin("published_shelf_snapshots as s", "s.id", "item.id")
    .where("item.publication_status", "=", "published")
    .where("item.visibility", "=", "public");
}

function shelfMetadata(db: Db) {
  return publishedShelf(db).select([
    "s.id", "s.kind", "s.title", "s.creator", "s.year", "s.rating", "s.status", "s.date",
    "s.tags", "s.quote", "s.review", "s.cover", "s.link"
  ]);
}

function shelfPublicView(row: WireShelf): WireShelf {
  return { ...row, rating: numberOrNull(row.rating), tags: tagsOrNull(row.tags), coverUrl: row.cover };
}

export async function listPublicShelf(db: Db, page?: PublicPageRequest): Promise<WireShelf[]> {
  let query = shelfMetadata(db).orderBy("s.published_at", "desc").orderBy("s.id", "asc");
  if (page) query = query.limit(page.limit).offset(page.offset);
  return (await query.execute()).map(shelfPublicView);
}

export async function countPublicShelf(db: Db): Promise<number> {
  const row = await publishedShelf(db).select(db.fn.countAll().as("count")).executeTakeFirstOrThrow();
  return Number(row.count);
}

export async function getPublicShelf(db: Db, id: string): Promise<WireShelf> {
  const row = await shelfMetadata(db).where("s.id", "=", id).executeTakeFirst();
  if (!row) throw errors.notFound("收藏不存在");
  return shelfPublicView(row);
}

const kinds: ContentType[] = ["essays", "notes", "files", "shelf"];

/** Shared projection for the compact index and the small homepage selections. */
function indexQuery(db: Db, kind: ContentRes | "shelf") {
  if (kind === "shelf") {
    return publishedShelf(db).select([
      sql<"shelf">`'shelf'`.as("kind"), "s.id", "s.title", "s.date", "s.published_at", "s.kind as shelfKind",
      sql<string>`coalesce(s.quote, s.creator, '')`.as("summary"),
      sql<string>`case s.kind when 'book' then '书' when 'film' then '影' else '音' end`.as("category"),
      sql<string[]>`coalesce(s.tags, '{}'::text[])`.as("tags"),
      sql<number | null>`s.rating::float8`.as("rating")
    ]);
  }
  return publishedArticles(db, kind).select([
    sql<ContentRes>`${kind}::text`.as("kind"), "a.id", "s.public_title as title", "s.published_at",
    sql<string>`coalesce(s.public_summary, '')`.as("summary"),
    sql<string | null>`s.public_meta->>'category'`.as("category"),
    sql<string | null>`coalesce(s.public_meta->>'updated', s.public_meta->>'date')`.as("date"),
    sql<string[]>`array(select jsonb_array_elements_text(
      case when jsonb_typeof(s.public_meta->'tags') = 'array' then s.public_meta->'tags' else '[]'::jsonb end
    ))`.as("tags")
  ]);
}

async function indexEntries(db: Db, kind: ContentType): Promise<IndexEntry[]> {
  if (kind === "files") {
    const rows = await publicFiles(db)
      .select(["id", "name", "kind", "ext", "size", "description", "updated_at"])
      .orderBy("updated_at", "desc").orderBy("id", "asc").execute();
    return rows.map(row => ({
      kind, id: row.id, title: row.name, summary: row.description ?? "", tags: [],
      date: dateOnly(row.updated_at), ext: row.ext, size: Number(row.size), fileKind: row.kind
    }));
  }
  const { rows } = await sql<IndexEntry & { published_at: Date }>`
    select * from (${indexQuery(db, kind)}) as entry order by published_at desc, id
  `.execute(db);
  return rows.map(({ published_at: _publishedAt, ...entry }) => entry);
}

export async function getPublicContentIndex(db: Db): Promise<ContentIndex> {
  const results = await Promise.allSettled(kinds.map(kind => indexEntries(db, kind)));
  const entries: IndexEntry[] = [];
  const failed: ContentType[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") failed.push(kinds[index]);
    else for (const entry of result.value) entries.push(entry);
  });
  return { entries, failed };
}

interface HomeSection {
  stats: PublicStat;
  tags: string[];
  recent?: IndexEntry[];
}

async function homeSection(db: Db, kind: ContentType): Promise<HomeSection> {
  if (kind === "files") {
    const row = await publicFiles(db).select([
      db.fn.countAll().as("count"), db.fn.max("updated_at").as("latest"), db.fn.sum("size").as("bytes")
    ]).executeTakeFirstOrThrow();
    return { stats: { count: Number(row.count), latest: dateOnly(row.latest), bytes: Number(row.bytes ?? 0) }, tags: [] };
  }

  // One statement per category. Only distinct tags and a bounded set of cards
  // leave PostgreSQL. Counts and cards share a single statement snapshot.
  const result = await sql<{ count: number; latest: string | null; tags: string[]; recent: IndexEntry[] | null }>`
    with visible as (${indexQuery(db, kind)})
    select count(*) as count, max(date) as latest,
      array(select distinct unnest(tags) from visible) as tags,
      (select jsonb_agg(to_jsonb(card) - 'published_at' order by published_at desc, id)
         from (select * from visible order by published_at desc, id limit ${kind === "essays" ? 3 : 6}) card
      ) as recent
    from visible
  `.execute(db);
  const row = result.rows[0];
  return { stats: { count: Number(row.count), latest: row.latest }, tags: row.tags, recent: row.recent ?? [] };
}

export async function getPublicHome(db: Db): Promise<HomeData> {
  const results = await Promise.allSettled(kinds.map(kind => homeSection(db, kind)));
  const stats: HomeData["stats"] = {};
  const latest: HomeData["latest"] = {};
  const failed: ContentType[] = [];
  const tags = new Set<string>();
  results.forEach((result, index) => {
    const kind = kinds[index];
    if (result.status === "rejected") {
      failed.push(kind);
      return;
    }
    const section = result.value;
    stats[kind] = section.stats;
    if (section.recent) latest[kind] = section.recent;
    for (const tag of section.tags) tags.add(tag);
  });
  return { stats, latest, failed, totalBytes: stats.files?.bytes ?? 0, tagCount: tags.size };
}

export async function getPublicContentVersion(db: Db): Promise<string> {
  const row = await db.selectFrom("public_content_version").select("version")
    .where("singleton", "=", true).executeTakeFirstOrThrow();
  return String(row.version);
}
