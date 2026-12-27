import { sql } from "kysely";
import { pagedTotal, type Db } from "../../db/index.js";
import { likePattern } from "../../lib/sql-like.js";
import { errors } from "../../http/errors.js";
import { dateOnly, iso, numberOrNull, publicUrlFor, tagsOrNull } from "../../http/serialize.js";
import { isValidId, normalizeId } from "../../lib/ids.js";
import { toDateOnly } from "../../lib/time.js";
import type { Visibility } from "../publication/assets.js";
import { writeAudit, type Actor } from "../audit/write.js";
import { deleteSubjectChecks } from "../publication/checks.js";
import { syncReferences } from "../assets/references.js";

export type ShelfKind = "book" | "film" | "music";
export type ConsumeStatus = "done" | "doing" | "want";
export type { Visibility };

export interface ShelfDraftInput {
  id: string;
  kind: ShelfKind;
  title: string;
  creator: string | null;
  year: number | null;
  rating: number | null;
  status: ConsumeStatus;
  date: string | null;
  tags: string[] | null;
  quote: string | null;
  review: string | null;
  cover: string | null;
  link: string | null;
}

export interface ShelfFilters {
  keyword?: string;
  kind?: string;
  status?: string;
  publicationStatus?: string;
  visibility?: string;
}

export interface Paging {
  page: number;
  pageSize: number;
  offset: number;
}

const KINDS: ShelfKind[] = ["book", "film", "music"];
const STATUSES: ConsumeStatus[] = ["done", "doing", "want"];

type ShelfRow = Awaited<ReturnType<typeof selectShelf>>;

async function selectShelf(exec: Db, id: string, forUpdate = false) {
  let query = exec.selectFrom("shelf_items").selectAll().where("id", "=", id);
  if (forUpdate) query = query.forUpdate();
  return query.executeTakeFirst();
}

export async function getShelfRow(
  exec: Db,
  id: string,
  forUpdate = false
): Promise<NonNullable<ShelfRow>> {
  const row = await selectShelf(exec, id, forUpdate);
  if (!row) throw errors.notFound("书架条目不存在");
  return row;
}

export function clampRating(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const clamped = Math.min(5, Math.max(0, value));
  return Math.round(clamped * 2) / 2;
}

export function coverAssetId(cover: string | null): string | null {
  if (!cover) return null;
  const match = /^asset:([A-Za-z0-9_-]{4,64})$/.exec(cover.trim());
  return match ? match[1] : null;
}

export function validateShelfInput(input: ShelfDraftInput): ShelfDraftInput {
  if (!KINDS.includes(input.kind)) {
    throw errors.validation([{ loc: ["body", "kind"], msg: "kind 只能是 book / film / music" }]);
  }
  if (!STATUSES.includes(input.status)) {
    throw errors.validation([{ loc: ["body", "status"], msg: "status 只能是 done / doing / want" }]);
  }
  if (input.link && !/^https?:\/\//i.test(input.link)) {
    throw errors.validation([{ loc: ["body", "link"], msg: "链接必须是 http(s) 地址" }]);
  }
  if (input.cover && !coverAssetId(input.cover) && !/^https?:\/\//i.test(input.cover)) {
    throw errors.validation([{ loc: ["body", "cover"], msg: "封面必须是 asset:<fileId> 或 http(s) 地址" }]);
  }
  if (input.year !== null && (!Number.isInteger(input.year) || input.year < 0 || input.year > 3000)) {
    throw errors.validation([{ loc: ["body", "year"], msg: "年份不合法" }]);
  }
  return { ...input, rating: clampRating(input.rating) };
}

interface CoverInfo {
  visibility: Visibility;
  url: string | null;
  targets: Set<string>;
}

async function loadCovers(exec: Db, rows: NonNullable<ShelfRow>[]) {
  const ids = new Set(rows.map(row => coverAssetId(row.cover)).filter((id): id is string => id !== null));
  const covers = new Map<string, CoverInfo>();
  if (!ids.size) return covers;

  const files = await exec
    .selectFrom("files")
    .leftJoin("file_references", "files.id", "file_references.file_id")
    .select(["files.id", "files.ext", "files.visibility", "file_references.owner", "file_references.target_id"])
    .where("files.id", "in", [...ids])
    .where("files.deleted_at", "is", null)
    .where("files.status", "=", "ready")
    .distinct()
    .execute();
  for (const file of files) {
    let cover = covers.get(file.id);
    if (!cover) {
      cover = {
        visibility: file.visibility,
        url: file.visibility === "public" ? publicUrlFor(file) : null,
        targets: new Set<string>()
      };
      covers.set(file.id, cover);
    }
    if (file.owner && file.target_id) cover.targets.add(`${file.owner}:${file.target_id}`);
  }
  return covers;
}

export async function shelfView(exec: Db, row: NonNullable<ShelfRow>) {
  return renderShelf(row, await loadCovers(exec, [row]));
}

function renderShelf(row: NonNullable<ShelfRow>, covers: Map<string, CoverInfo>) {
  const assetId = coverAssetId(row.cover);
  const cover = assetId ? covers.get(assetId) : undefined;
  const shared = cover !== undefined && (cover.targets.size > 1 ||
    (cover.targets.size === 1 && !cover.targets.has(`shelf:${row.id}`)));
  const draftUrl = assetId ? cover?.url ?? null : row.cover;
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    creator: row.creator,
    year: row.year,
    rating: numberOrNull(row.rating),
    status: row.status,
    date: dateOnly(row.date),
    tags: tagsOrNull(row.tags),
    quote: row.quote,
    review: row.review,
    cover: row.cover,
    link: row.link,
    publicationStatus: row.publication_status,
    hasUnpublishedChanges: row.publication_status !== "published" || row.content_revision !== row.published_content_revision,
    visibility: row.visibility,
    revision: row.revision,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    publishedAt: iso(row.published_at),
    publishedRevision: row.published_revision,
    coverVisibility: cover?.visibility ?? null,
    coverShared: shared,
    coverUrl: row.publication_status === "published" ? row.published_cover : draftUrl
  };
}

export async function listShelf(
  db: Db,
  filters: ShelfFilters,
  paging: Paging
) {
  let query = db
    .selectFrom("shelf_items")
    .selectAll()
    .select(sql<string>`count(*) over ()`.as("total_count"));

  const keyword = filters.keyword?.trim();
  if (keyword) {
    const like = likePattern(keyword);
    query = query.where(eb =>
      eb.or([
        eb("title", "ilike", like),
        eb("creator", "ilike", like),
        eb("quote", "ilike", like),
        eb("review", "ilike", like)
      ])
    );
  }
  if (filters.kind && KINDS.includes(filters.kind as ShelfKind)) {
    query = query.where("kind", "=", filters.kind as ShelfKind);
  }
  if (filters.status && STATUSES.includes(filters.status as ConsumeStatus)) {
    query = query.where("status", "=", filters.status as ConsumeStatus);
  }
  if (filters.publicationStatus === "draft" || filters.publicationStatus === "published") {
    query = query.where("publication_status", "=", filters.publicationStatus);
  }
  if (filters.visibility === "public" || filters.visibility === "private") {
    query = query.where("visibility", "=", filters.visibility);
  }

  const rows = await query
    .orderBy("updated_at", "desc")
    .limit(paging.pageSize)
    .offset(paging.offset)
    .execute();
  const total = await pagedTotal(rows as Array<{ total_count: string }>, () => query.orderBy("updated_at", "desc").limit(1).execute());
  const covers = await loadCovers(db, rows);
  const items = rows.map(row => renderShelf(row, covers));
  return { items, total };
}

export async function getShelfView(db: Db, id: string) {
  return shelfView(db, await getShelfRow(db, id));
}

export async function createShelfItem(
  db: Db,
  actor: Actor,
  input: ShelfDraftInput
) {
  const data = validateShelfInput(input);
  const id = normalizeId(data.id);
  if (!isValidId(id)) throw errors.validation([{ loc: ["body", "id"], msg: "ID 不合法" }]);
  return db.transaction().execute(async trx => {
    const existing = await trx.selectFrom("shelf_items").select("id").where("id", "=", id).executeTakeFirst();
    if (existing) throw errors.duplicateId();
    const now = new Date();
    const row = await trx
      .insertInto("shelf_items")
      .values({
        id,
        kind: data.kind,
        title: data.title,
        creator: data.creator,
        year: data.year,
        rating: data.rating === null ? null : data.rating.toFixed(1),
        status: data.status,
        date: data.date ?? toDateOnly(now),
        tags: data.tags,
        quote: data.quote,
        review: data.review,
        cover: data.cover,
        link: data.link,
        publication_status: "draft",
        visibility: "private",
        cover_visibility: null,
        revision: 1,
        created_at: now,
        updated_at: now,
        published_at: null,
        published_revision: null,
        created_by: actor.userId
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const assetId = coverAssetId(data.cover);
    await syncReferences(
      trx,
      { owner: "shelf", targetId: id, usage: "cover" },
      assetId ? [assetId] : []
    );
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.create",
      resourceType: "shelf",
      resourceId: id,
      after: { title: row.title },
      ipHash: actor.ipHash
    });
    return shelfView(trx, row);
  });
}

export async function saveShelfItem(
  db: Db,
  actor: Actor,
  id: string,
  input: ShelfDraftInput & { baseRevision: number }
) {
  const data = validateShelfInput(input);
  return db.transaction().execute(async trx => {
    const current = await getShelfRow(trx, id, true);
    if (current.revision !== input.baseRevision) throw errors.revisionConflict(current.revision);

    const row = await trx
      .updateTable("shelf_items")
      .set({
        kind: data.kind,
        title: data.title,
        creator: data.creator,
        year: data.year,
        rating: data.rating === null ? null : data.rating.toFixed(1),
        status: data.status,
        date: data.date,
        tags: data.tags,
        quote: data.quote,
        review: data.review,
        cover: data.cover,
        link: data.link,
        revision: current.revision + 1,
        updated_at: new Date()
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const assetId = coverAssetId(data.cover);
    await syncReferences(
      trx,
      { owner: "shelf", targetId: id, usage: "cover" },
      assetId ? [assetId] : []
    );
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.save",
      resourceType: "shelf",
      resourceId: id,
      before: { title: current.title, revision: current.revision },
      after: { title: row.title, revision: row.revision },
      ipHash: actor.ipHash
    });
    return shelfView(trx, row);
  });
}

export async function deleteShelfItem(
  db: Db,
  actor: Actor,
  id: string,
  baseRevision: number
): Promise<{ deleted: true }> {
  return db.transaction().execute(async trx => {
    const current = await getShelfRow(trx, id, true);
    if (current.revision !== baseRevision) throw errors.revisionConflict(current.revision);
    await deleteSubjectChecks(trx, "shelf", id);
    await trx.deleteFrom("file_references").where("owner", "=", "shelf").where("target_id", "=", id).execute();
    await trx.deleteFrom("shelf_items").where("id", "=", id).execute();
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "shelf.delete",
      resourceType: "shelf",
      resourceId: id,
      before: { title: current.title },
      ipHash: actor.ipHash
    });
    return { deleted: true as const };
  });
}
