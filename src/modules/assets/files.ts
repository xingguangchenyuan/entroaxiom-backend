import { rm } from "node:fs/promises";
import { sql } from "kysely";
import { pagedTotal, type Db, type Executor } from "../../db/index.js";
import { likePattern } from "../../lib/sql-like.js";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { iso, publicUrlFor } from "../../http/serialize.js";
import { randomId } from "../../lib/crypto.js";
import { BLOCKED_EXTENSIONS, describeExtension, extensionOf, sanitizeFileName, sniffContentMismatch } from "../../lib/mime.js";
import { writeAudit, type Actor } from "../audit/write.js";
import {
  copyStoredFile,
  lockStoragePath,
  storageKeyFor,
  storedSourceSize,
  readStoredSourceHead,
  type StoredFileSource,
  stageStoredFile,
  commitStagedFile
} from "./storage.js";
import { withStorageTransaction, type StorageTransactionCleanup } from "./storage-transaction.js";

export type FileKind = "image" | "pdf" | "archive" | "doc" | "other";

export interface FileFilters {
  keyword?: string;
  kind?: string;
  visibility?: string;
  unused?: boolean;
  sort?: string;
}

export interface Paging {
  page: number;
  pageSize: number;
  offset: number;
}

type FileRow = Awaited<ReturnType<typeof selectFile>>;

async function selectFile(exec: Executor, id: string, forUpdate = false) {
  let query = exec
    .selectFrom("files")
    .selectAll()
    .where("id", "=", id)
    .where("deleted_at", "is", null);
  if (forUpdate) query = query.forUpdate();
  return query.executeTakeFirst();
}

export async function getFileRow(
  exec: Executor,
  id: string,
  forUpdate = false
): Promise<NonNullable<FileRow>> {
  const row = await selectFile(exec, id, forUpdate);
  if (!row) throw errors.notFound("文件不存在");
  return row;
}

export function fileView(row: NonNullable<FileRow>, referenceCount: number, hasPublishedReferences?: boolean) {
  const isPublic = row.visibility === "public" && row.status === "ready";
  const url = isPublic ? publicUrlFor({ id: row.id, ext: row.ext }) : null;
  return {
    id: row.id,
    name: row.name,
    ext: row.ext,
    kind: row.kind,
    size: Number(row.size),
    updatedAt: iso(row.updated_at),
    createdAt: iso(row.created_at),
    description: row.description,
    visibility: row.visibility,
    revision: row.revision,
    referenceCount,
    hasPublishedReferences,
    publicSrc: url,
    publicUrl: url,
    mime: row.mime,
    visible: isPublic,
    status: row.status
  };
}

async function referenceCounts(exec: Executor, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await exec
    .selectFrom("file_references")
    .select(["file_id", eb => eb.fn.countAll<string>().as("count")])
    .where("file_id", "in", ids)
    .groupBy("file_id")
    .execute();
  return new Map(rows.map(row => [row.file_id, Number(row.count)]));
}

export async function listFiles(
  db: Db,
  filters: FileFilters,
  paging: Paging
) {
  let query = db
    .selectFrom("files")
    .selectAll()
    .select(sql<string>`count(*) over ()`.as("total_count"))
    .where("deleted_at", "is", null);

  const keyword = filters.keyword?.trim();
  if (keyword) {
    const like = likePattern(keyword);
    query = query.where(eb =>
      eb.or([eb("name", "ilike", like), eb("description", "ilike", like), eb("id", "ilike", like)])
    );
  }
  if (filters.kind && ["image", "pdf", "archive", "doc", "other"].includes(filters.kind)) {
    query = query.where("kind", "=", filters.kind as FileKind);
  }
  if (filters.visibility === "public" || filters.visibility === "private") {
    query = query.where("visibility", "=", filters.visibility);
  }
  if (filters.unused === true) {
    query = query.where(eb =>
      eb.not(
        eb.exists(
          eb.selectFrom("file_references").select("file_references.id").whereRef("file_references.file_id", "=", "files.id")
        )
      )
    );
  }

  query =
    filters.sort === "size"
      ? query.orderBy("size", "desc").orderBy("id", "desc")
      : query.orderBy("updated_at", "desc").orderBy("id", "desc");

  const rows = await query.limit(paging.pageSize).offset(paging.offset).execute();
  const total = await pagedTotal(rows as Array<{ total_count: string }>, () => query.limit(1).execute());
  const counts = await referenceCounts(db, rows.map(row => row.id));
  return {
    items: rows.map(row => fileView(row as NonNullable<FileRow>, counts.get(row.id) ?? 0)),
    total
  };
}

/** 旧数据可能把 keep-private 的占位符也登记成发布引用，需要核对快照中的实际地址。 */
export async function hasPublishedReferences(exec: Executor, file: { id: string; ext: string }): Promise<boolean> {
  const url = publicUrlFor(file);
  const reference = await exec
    .selectFrom("file_references as ref")
    .leftJoin("published_article_snapshots as article", "article.article_id", "ref.target_id")
    .leftJoin("published_shelf_snapshots as shelf", "shelf.id", "ref.target_id")
    .select("ref.id")
    .where("ref.file_id", "=", file.id)
    .where("ref.usage", "=", "published")
    .where(eb => eb.or([
      eb.and([eb("ref.owner", "=", "shelf"), eb("shelf.cover", "=", url)]),
      eb.and([eb("ref.owner", "!=", "shelf"), sql<boolean>`strpos(article.public_body, ${url}) > 0`])
    ]))
    .executeTakeFirst();
  return Boolean(reference);
}

export async function getFileView(db: Db, id: string) {
  const row = await getFileRow(db, id);
  const counts = await referenceCounts(db, [id]);
  return fileView(row, counts.get(id) ?? 0, await hasPublishedReferences(db, row));
}

export interface FileInput {
  originalName: string;
  displayName: string | null;
  description: string | null;
  visibility: "public" | "private";
  data: StoredFileSource;
}

/** 上传与导入共用校验和暂存，耗时的附件复制在申请数据库连接前完成。 */
export async function prepareFileRecord(input: FileInput) {
  const { config } = getContext();
  const ext = extensionOf(input.originalName);
  if (!ext) throw errors.unsupportedType("无法识别文件扩展名");
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw errors.unsupportedType("本版本不接受 SVG 上传：SVG 可能被当作同源文档执行脚本，请先转成 PNG/WebP");
  }
  if (!config.allowedExtensions.includes(ext)) throw errors.unsupportedType(`不支持 .${ext} 类型的文件`);
  const size = await storedSourceSize(input.data);
  if (size > config.maxFileBytes) throw errors.fileTooLarge(config.maxFileBytes);
  const mismatch = sniffContentMismatch(ext, await readStoredSourceHead(input.data));
  if (mismatch) throw errors.unsupportedType(mismatch);

  const id = randomId(8);
  return {
    stagingPath: await stageStoredFile(config, input.data),
    record: {
      id,
      name: sanitizeFileName(input.displayName ?? input.originalName),
      ext,
      ...describeExtension(ext),
      size,
      storage_key: storageKeyFor(id, ext),
      visibility: input.visibility,
      description: input.description
    }
  };
}

export type PreparedFile = Awaited<ReturnType<typeof prepareFileRecord>>;

export async function discardStagedFile(stagingPath: string): Promise<void> {
  await rm(stagingPath, { force: true }).catch(error => {
    getContext().logger.error({ err: error, stagingPath }, "删除上传暂存文件失败");
  });
}

export async function insertPreparedFile(
  trx: Executor,
  cleanup: StorageTransactionCleanup,
  actor: Actor,
  prepared: PreparedFile
) {
  const { record, stagingPath } = prepared;
  const row = await trx
    .insertInto("files")
    .values({ ...record, created_by: actor.userId })
    .returningAll()
    .executeTakeFirstOrThrow();
  await writeAudit(trx, {
    actorUserId: actor.userId,
    action: "file.upload",
    resourceType: "file",
    resourceId: row.id,
    after: { name: row.name, size: Number(row.size), visibility: row.visibility },
    ipHash: actor.ipHash
  });
  await lockStoragePath(trx, row.visibility, row.storage_key);
  const intent = await commitStagedFile(getContext().config, stagingPath, row.visibility, row.storage_key);
  cleanup.created(intent, "file.upload");
  return fileView(row, 0, false);
}

export async function createFileRecord(db: Db, actor: Actor, input: FileInput) {
  const prepared = await prepareFileRecord(input);
  try {
    return await withStorageTransaction(db, (trx, cleanup) => insertPreparedFile(trx, cleanup, actor, prepared));
  } finally {
    await discardStagedFile(prepared.stagingPath);
  }
}

/** 调用方持有文件行锁。先建立新副本，事务提交后再清理旧目录。 */
async function changeStoredVisibility(
  trx: Executor,
  cleanup: StorageTransactionCleanup,
  current: NonNullable<FileRow>,
  visibility: "public" | "private",
  operation: string
): Promise<string> {
  const storageKey = storageKeyFor(current.id, current.ext);
  await lockStoragePath(trx, visibility, storageKey);
  const intent = await copyStoredFile(
    getContext().config,
    { visibility: current.visibility, storageKey: current.storage_key },
    { visibility, storageKey }
  );
  cleanup.created(intent, operation);
  cleanup.deleteAfterCommit(current.visibility, current.storage_key, operation);
  await trx
    .updateTable("file_references")
    .set({ is_public: visibility === "public", updated_at: new Date() })
    .where("file_id", "=", current.id)
    .where("usage", "!=", "published")
    .execute();
  return storageKey;
}

export async function updateFileRecord(
  db: Db,
  actor: Actor,
  id: string,
  input: {
    name?: string;
    description?: string | null;
    visibility?: "public" | "private";
    baseRevision: number;
  }
) {
  return withStorageTransaction(db, async (trx, cleanup) => {
    const current = await getFileRow(trx, id, true);
    if (current.revision !== input.baseRevision) throw errors.revisionConflict(current.revision);
    const published = await hasPublishedReferences(trx, current);
    const visibility = input.visibility ?? current.visibility;
    let storageKey = current.storage_key;
    if (visibility !== current.visibility) {
      if (visibility === "private" && published) {
        const message = "公开内容仍在使用这个文件，请先更新或撤回公开内容";
        throw errors.fileInUse([{ loc: ["body", "visibility"], msg: message }], message);
      }
      storageKey = await changeStoredVisibility(trx, cleanup, current, visibility, "file.update");
    }

    const row = await trx
      .updateTable("files")
      .set({
        name: input.name === undefined ? current.name : sanitizeFileName(input.name),
        description: input.description === undefined ? current.description : input.description,
        visibility,
        storage_key: storageKey,
        revision: current.revision + 1,
        updated_at: new Date()
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "file.update",
      resourceType: "file",
      resourceId: id,
      before: { name: current.name, visibility: current.visibility, revision: current.revision },
      after: { name: row.name, visibility: row.visibility, revision: row.revision },
      ipHash: actor.ipHash
    });

    const counts = await referenceCounts(trx, [id]);
    return fileView(row, counts.get(id) ?? 0, published);
  });
}

export async function deleteFileRecord(
  db: Db,
  actor: Actor,
  id: string,
  baseRevision: number
): Promise<{ deleted: true }> {
  return withStorageTransaction(db, async (trx, storageCleanup) => {
    const current = await getFileRow(trx, id, true);
    if (current.revision !== baseRevision) throw errors.revisionConflict(current.revision);

    // 只有「当前稿 / 线上快照 / 封面」算真正占用；history 里的 version 引用只是给版本对比看的，
    // 拿它挡住删除会让文件一旦发布过就永远删不掉（版本清理前一直 409）。删文件时这些行会跟着级联消失。
    const refs = await trx
      .selectFrom("file_references")
      .select(["usage", "owner", "target_id", "target_version"])
      .where("file_id", "=", id)
      .where("usage", "in", ["working", "published", "cover"])
      .execute();
    if (refs.length > 0) {
      throw errors.fileInUse(
        refs.map(ref => ({
          loc: ["body", "fileId"],
          msg: `${ref.owner} ${ref.target_id}（${ref.usage}）仍在引用该文件`
        }))
      );
    }

    await lockStoragePath(trx, current.visibility, current.storage_key);
    await trx.deleteFrom("files").where("id", "=", id).execute();
    await writeAudit(trx, {
      actorUserId: actor.userId,
      action: "file.delete",
      resourceType: "file",
      resourceId: id,
      before: { name: current.name, size: Number(current.size) },
      ipHash: actor.ipHash
    });
    storageCleanup.deleteAfterCommit(current.visibility, current.storage_key, "file.delete");
    return { deleted: true as const };
  });
}

/** 同一个原件复用同一个公开副本，原件行锁将并发发布串行化。 */
export async function copyFileForPublish(
  exec: Executor,
  actor: Actor,
  fileId: string,
  cleanup: StorageTransactionCleanup
): Promise<string> {
  const source = await getFileRow(exec, fileId, true);
  const preferredId = `${fileId}-pub`;
  const existing = await exec
    .selectFrom("files")
    .select(["id", "ext", "visibility", "status", "deleted_at"])
    .where("id", "=", preferredId)
    .forUpdate()
    .executeTakeFirst();
  if (existing && !existing.deleted_at && existing.visibility === "public" && existing.status === "ready" && existing.ext === source.ext) {
    return existing.id;
  }

  const id = existing ? randomId(8) : preferredId;
  const storageKey = storageKeyFor(id, source.ext);
  await exec
    .insertInto("files")
    .values({
      id,
      name: source.name,
      ext: source.ext,
      mime: source.mime,
      kind: source.kind,
      size: Number(source.size),
      storage_key: storageKey,
      visibility: "public",
      description: source.description,
      created_by: actor.userId
    })
    .execute();
  await writeAudit(exec, {
    actorUserId: actor.userId,
    action: "file.copy-public",
    resourceType: "file",
    resourceId: id,
    after: { copiedFrom: fileId },
    ipHash: actor.ipHash
  });
  await lockStoragePath(exec, "public", storageKey);
  const intent = await copyStoredFile(
    getContext().config,
    { visibility: source.visibility, storageKey: source.storage_key },
    { visibility: "public", storageKey }
  );
  cleanup.created(intent, "file.copy-public");
  return id;
}

export async function makeFilePublic(
  exec: Executor,
  actor: Actor,
  fileId: string,
  cleanup: StorageTransactionCleanup
): Promise<void> {
  const current = await getFileRow(exec, fileId, true);
  if (current.visibility === "public") return;
  const storageKey = await changeStoredVisibility(exec, cleanup, current, "public", "file.make-public");
  await exec
    .updateTable("files")
    .set({
      visibility: "public",
      storage_key: storageKey,
      revision: current.revision + 1,
      updated_at: new Date()
    })
    .where("id", "=", fileId)
    .execute();
  await writeAudit(exec, {
    actorUserId: actor.userId,
    action: "file.make-public",
    resourceType: "file",
    resourceId: fileId,
    before: { visibility: current.visibility },
    after: { visibility: "public" },
    ipHash: actor.ipHash
  });
}
