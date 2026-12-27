import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Db, Executor } from "../../db/index.js";
import { getContext } from "../../context.js";
import { errors } from "../../http/errors.js";
import { iso } from "../../http/serialize.js";
import { randomId } from "../../lib/crypto.js";
import { parseFrontmatter } from "../../lib/frontmatter.js";
import { isValidId, normalizeId, slugify } from "../../lib/ids.js";
import {
  checkedPreviewDirectory,
  discardFailedPreview,
  lockPreviewRegistration,
  newPreviewDirectory
} from "../assets/staging.js";
import { writeDraft, type DraftFields, type DraftWrite } from "../content/drafts.js";
import { extensionOf, sanitizeFileName } from "../../lib/mime.js";
import {
  MARKDOWN_EXTENSIONS, normalizeRef, replaceRefs, resolveAssets,
  type ImportAssetView, type ImportFile, type ImportWarning
} from "./assets.js";
import { addMinutes } from "../../lib/time.js";
import { unpackArchive } from "../../jobs/archive.js";
import { discardStagedFile, insertPreparedFile, prepareFileRecord, type PreparedFile } from "../assets/files.js";
import { storedSourceSize, type StoredFileSource } from "../assets/storage.js";
import { withStorageTransaction } from "../assets/storage-transaction.js";
import { insertVersion, getArticleRow } from "../content/articles.js";
import { writeAudit, type Actor } from "../audit/write.js";
import type { ContentRes } from "../../db/types.js";

export interface ImportCandidate {
  path: string;
  title: string | null;
  size: number;
}

export interface ImportConflict {
  id: string;
  title: string;
  updatedAt: string | null;
  revision: number;
}

export interface ImportPreview {
  importId: string;
  expiresAt: string | null;
  type: ContentRes;
  candidates: ImportCandidate[];
  selectedPath: string | null;
  draft: Record<string, unknown> | null;
  unknownFrontmatter: string[];
  assets: ImportAssetView[];
  warnings: ImportWarning[];
  conflicts: ImportConflict[];
  committable: boolean;
  missingCount: number;
}

export interface CommitInput {
  mode: "create" | "update";
  targetId?: string;
  baseRevision?: number;
  draft: {
    id?: string;
    title: string;
    summary?: string | null;
    category?: string | null;
    tags?: string[] | null;
    date?: string | null;
    updated?: string | null;
    body: string;
    mood?: string | null;
    place?: string | null;
  };
  includeUnreferencedPaths?: string[];
}

const KNOWN_FRONTMATTER = new Set([
  "id", "title", "summary", "category", "tags", "date", "updated",
  "mood", "place", "visibility", "status"
]);

type ImportRow = NonNullable<Awaited<ReturnType<typeof selectImport>>>;

async function selectImport(db: Db, id: string) {
  return db.selectFrom("imports").selectAll().where("id", "=", id).executeTakeFirst();
}

async function walk(directory: string, base = ""): Promise<ImportFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: ImportFile[] = [];
  for (const entry of entries) {
    const relPath = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, relPath)));
    } else if (entry.isFile()) {
      const info = await stat(full);
      files.push({ relPath, size: info.size });
    }
  }
  return files;
}

function draftFromMarkdown(raw: string): {
  draft: Record<string, unknown> | null;
  unknownFrontmatter: string[];
  body: string;
  title: string | null;
} {
  const parsed = parseFrontmatter(raw);
  const data = parsed.data;
  const unknownFrontmatter = Object.keys(data).filter(key => !KNOWN_FRONTMATTER.has(key));
  const body = parsed.body.trimStart();
  const title = typeof data.title === "string" && data.title.trim() ? data.title.trim() : null;

  if (!parsed.present) {
    return { draft: null, unknownFrontmatter, body, title: null };
  }

  const asString = (value: unknown): string | null =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  const tags = Array.isArray(data.tags)
    ? (data.tags as unknown[]).filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : null;

  const draft: Record<string, unknown> = {
    id: asString(data.id) ?? (title ? slugify(title, "import") : ""),
    title: title ?? "",
    body,
    summary: asString(data.summary),
    category: asString(data.category),
    tags: tags && tags.length > 0 ? tags : null,
    date: asString(data.date),
    updated: asString(data.updated),
    mood: asString(data.mood),
    place: asString(data.place)
  };
  return { draft, unknownFrontmatter, body, title };
}

/** 未选中文档只读取 frontmatter，遇到结束分隔符就关闭文件。 */
async function readMarkdownHeader(filename: string): Promise<string> {
  const input = createReadStream(filename, { encoding: "utf8", highWaterMark: 4096 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const header: string[] = [];
  try {
    for await (const line of lines) {
      if (header.length === 0 && !line.startsWith("---")) return "";
      header.push(line);
      if (header.length > 1 && line.trim() === "---") return header.join("\n");
    }
    return "";
  } finally {
    lines.close();
    input.destroy();
  }
}

async function computePreview(db: Db, row: ImportRow, files: ImportFile[]): Promise<ImportPreview> {
  const config = getContext().config;
  const res = row.resource_type;
  const mdFiles = files.filter(file => MARKDOWN_EXTENSIONS.has(extensionOf(file.relPath)));
  let selectedPath = row.selected_path ?? (mdFiles.length === 1 ? mdFiles[0].relPath : null);
  const candidates: ImportCandidate[] = [];
  // 含多篇文章的包在预览时记录候选标题，切换文章只需读取新选中的正文。
  const cachePath = path.join(path.dirname(row.temp_dir), "candidate-titles.json");
  const cache = mdFiles.length > 1 && row.selected_path
    ? await readFile(cachePath, "utf8").catch(() => null)
    : null;
  const titles = new Map<string, string | null>(cache ? JSON.parse(cache) : []);
  for (const file of mdFiles) {
    if (file.size > config.maxBodyBytes) throw errors.fileTooLarge(config.maxBodyBytes);
    if (file.relPath !== selectedPath && !titles.has(file.relPath)) {
      const header = await readMarkdownHeader(path.join(row.temp_dir, file.relPath)).catch(() => "");
      titles.set(file.relPath, draftFromMarkdown(header).title);
    }
    candidates.push({ path: file.relPath, title: titles.get(file.relPath) ?? null, size: file.size });
  }
  if (!row.selected_path && mdFiles.length > 1) {
    await writeFile(cachePath, JSON.stringify([...titles]), { mode: 0o600 });
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));

  const warnings: ImportWarning[] = [];
  let draft: Record<string, unknown> | null = null;
  let unknownFrontmatter: string[] = [];
  let body = "";

  if (selectedPath) {
    const target = files.find(file => file.relPath === selectedPath);
    if (!target) {
      selectedPath = null;
      warnings.push({ code: "ENTRY_MISSING", severity: "warning", message: "选中的 Markdown 在临时目录里已不存在" });
    } else {
      const raw = await readFile(path.join(row.temp_dir, target.relPath), "utf8").catch(() => null);
      if (raw === null) {
        warnings.push({
          code: "ENTRY_UNREADABLE",
          severity: "error",
          message: "Markdown 不是有效的 UTF-8 文本",
          path: target.relPath
        });
      } else {
        const parsed = draftFromMarkdown(raw);
        const candidate = candidates.find(candidate => candidate.path === target.relPath);
        if (candidate) candidate.title = parsed.title;
        draft = parsed.draft;
        unknownFrontmatter = parsed.unknownFrontmatter;
        body = parsed.body;
        if (parsed.unknownFrontmatter.length > 0) {
          warnings.push({
            code: "UNKNOWN_FRONTMATTER",
            severity: "info",
            message: `以下 frontmatter 字段不会被导入：${parsed.unknownFrontmatter.join("、")}`,
            path: target.relPath
          });
        }
        if (!draft) {
          // 普通 Markdown 也需要可编辑的草稿，管理端据此显示标题和正文输入框。
          draft = { id: "", title: "", body };
          warnings.push({
            code: "NO_FRONTMATTER",
            severity: "warning",
            message: "这段 Markdown 没有 frontmatter，标题与摘要需要手工填写",
            path: target.relPath
          });
        }
      }
    }
  }

  const resolved = resolveAssets(files, selectedPath, body, config.allowedExtensions);
  warnings.push(...resolved.warnings);
  const { assets, missingCount } = resolved;
  const conflicts: ImportConflict[] = [];
  const draftId = typeof draft?.id === "string" ? normalizeId(draft.id) : "";
  if (draftId) {
    const existing = await db
      .selectFrom("articles")
      .select(["id", "title", "updated_at", "revision"])
      .where("id", "=", draftId)
      .where("resource_type", "=", res)
      .executeTakeFirst();
    if (existing) {
      conflicts.push({
        id: existing.id,
        title: existing.title,
        updatedAt: iso(existing.updated_at),
        revision: existing.revision
      });
      warnings.push({
        code: "ID_CONFLICT",
        severity: "warning",
        message: `已存在同 ID 的内容（${existing.title}），要覆盖请显式使用更新模式`,
        path: selectedPath ?? undefined
      });
    }
  }

  const preview: ImportPreview = {
    importId: row.id,
    expiresAt: iso(row.expires_at),
    type: res,
    candidates,
    selectedPath,
    draft,
    unknownFrontmatter,
    assets,
    warnings,
    conflicts,
    committable: draft !== null && missingCount === 0,
    missingCount
  };
  return preview;
}

export async function loadOwnedImport(db: Db, importId: string, actor: Actor): Promise<ImportRow> {
  const row = await selectImport(db, importId);
  if (!row || row.status === "deleted") throw errors.importExpired();
  if (row.user_id !== actor.userId) throw errors.forbidden("这个导入任务不属于当前账号");
  if (row.status !== "open") throw errors.importExpired();
  const expiresAt = new Date(row.expires_at).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw errors.importExpired();
  return row;
}

async function persistAssetRows(
  db: Db,
  importId: string,
  assets: ImportAssetView[],
  fileIds?: Map<string, string>
): Promise<void> {
  await db.deleteFrom("import_assets").where("import_id", "=", importId).execute();
  if (assets.length === 0) return;
  await db
    .insertInto("import_assets")
    .values(
      assets.map(asset => ({
        import_id: importId,
        path: asset.path,
        name: asset.name,
        kind: asset.kind,
        size: asset.size,
        file_id: fileIds?.get(asset.path) ?? null,
        referenced: asset.referenced,
        state: asset.state,
        note: asset.note ?? null
      }))
    )
    .execute();
}

/** 预览：把上传的 md / zip 落到临时目录，解析 frontmatter 与资源引用。永不发布。 */
export async function createPreview(
  db: Db,
  actor: Actor,
  input: { data: StoredFileSource; filename: string; res: ContentRes },
  complete?: (trx: Executor, preview: ImportPreview) => Promise<void>
): Promise<ImportPreview> {
  const config = getContext().config;
  const originalName = sanitizeFileName(input.filename);
  const ext = extensionOf(originalName);
  const isZip = ext === "zip";
  if (!isZip && !MARKDOWN_EXTENSIONS.has(ext)) {
    throw errors.unsupportedType("只支持 .md / .markdown / .zip 文件");
  }
  if (await storedSourceSize(input.data) > config.maxArchiveBytes) {
    throw errors.archiveTooLarge(`压缩包不能超过 ${Math.floor(config.maxArchiveBytes / 1024 / 1024)} MB`);
  }

  const importId = randomId(12);
  const tempDir = newPreviewDirectory(config, importId);
  await mkdir(tempDir, { mode: 0o700 });

  let registering = false;
  try {
    if (isZip) {
      const archivePath = typeof input.data === "string" ? input.data : path.join(tempDir, "source.zip");
      if (Buffer.isBuffer(input.data)) await writeFile(archivePath, input.data);
      const limits = {
        maxEntries: config.maxArchiveEntries,
        maxArchiveBytes: config.maxArchiveBytes,
        maxExpandedBytes: config.maxExpandedBytes,
        maxEntryBytes: Math.min(config.maxFileBytes, config.maxExpandedBytes),
        timeoutMs: config.importTimeoutMs
      };
      const contentDir = path.join(tempDir, "content");
      await mkdir(contentDir, { recursive: true });
      await unpackArchive(archivePath, contentDir, limits);
    } else {
      const contentDir = path.join(tempDir, "content");
      await mkdir(contentDir, { recursive: true });
      const target = path.join(contentDir, originalName);
      if (Buffer.isBuffer(input.data)) await writeFile(target, input.data);
      else await copyFile(input.data, target);
    }

    const now = new Date();
    const expiresAt = addMinutes(now, config.importTtlMinutes);
    const row: ImportRow = {
      id: importId,
      user_id: actor.userId,
      resource_type: input.res,
      original_name: originalName,
      archive_kind: isZip ? "zip" : "markdown",
      temp_dir: path.join(tempDir, "content"),
      selected_path: null,
      status: "open",
      cleaned_at: null,
      expires_at: expiresAt,
      created_at: now,
      updated_at: now
    };
    const preview = await computePreview(db, row, await walk(row.temp_dir));
    registering = true;
    await db.transaction().execute(async trx => {
      await lockPreviewRegistration(trx);
      await trx.insertInto("imports").values({ ...row, selected_path: preview.selectedPath }).execute();
      await persistAssetRows(trx, importId, preview.assets);
      await writeAudit(trx, {
        actorUserId: actor.userId,
        action: "import.preview",
        resourceType: "import",
        resourceId: importId,
        after: { originalName, res: input.res },
        ipHash: actor.ipHash
      });
      await complete?.(trx, preview);
    });
    return preview;
  } catch (error) {
    try {
      if (registering) await discardFailedPreview(db, importId);
      else await rm(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      getContext().logger.error({ err: cleanupError, importId }, "清理失败的导入预览时无法确认目录状态");
    }
    throw error;
  }
}

/** 在多个候选 md 之间切换；重新计算资源状态。 */
export async function selectCandidate(
  db: Db,
  actor: Actor,
  importId: string,
  targetPath: string
): Promise<ImportPreview> {
  const row = await loadOwnedImport(db, importId, actor);
  const files = await walk(row.temp_dir);
  const normalized = normalizeRef(targetPath);
  const target = files.find(file => file.relPath === normalized || file.relPath === targetPath);
  if (!target) throw errors.notFound("这个 Markdown 不在导入包里");
  if (!MARKDOWN_EXTENSIONS.has(extensionOf(target.relPath))) {
    throw errors.validation([{ loc: ["body", "path"], msg: "只能选择 .md / .markdown 文件" }]);
  }
  const preview = await computePreview(db, { ...row, selected_path: target.relPath }, files);
  await db.transaction().execute(async trx => {
    const selected = await trx
      .updateTable("imports")
      .set({ selected_path: target.relPath, updated_at: new Date() })
      .where("id", "=", importId)
      .where("status", "=", "open")
      .where("expires_at", ">", new Date())
      .executeTakeFirst();
    if (!selected.numUpdatedRows) throw errors.importExpired();
    await persistAssetRows(trx, importId, preview.assets);
  });
  return preview;
}

export interface CommitResult {
  articleId: string;
  title: string;
  createdAssets: number;
  linkedAssets: number;
  preservedVersion: string | null;
}

export function importUpdateTarget(input: CommitInput) {
  const targetId = input.targetId?.trim();
  if (!targetId) {
    throw errors.validation([{ loc: ["body", "targetId"], msg: "更新模式必须提供 targetId" }]);
  }
  if (typeof input.baseRevision !== "number") {
    throw errors.validation([{ loc: ["body", "baseRevision"], msg: "更新模式必须提供 baseRevision" }]);
  }
  return { targetId, baseRevision: input.baseRevision };
}

/** 提交导入：按选中的 md 建/更新工作稿，引用的资源落成私密文件。永不自动发布。 */
export async function commitImport(
  db: Db,
  actor: Actor,
  importId: string,
  input: CommitInput,
  job?: {
    selectedPath: string | null;
    targetCreatedAt: string | null;
    complete: (trx: Executor, result: CommitResult) => Promise<void>;
  }
): Promise<CommitResult> {
  const row = await loadOwnedImport(db, importId, actor);
  if (job && row.selected_path !== job.selectedPath) throw errors.importExpired();
  const res = row.resource_type;
  const title = input.draft.title?.trim() ?? "";
  if (!title) throw errors.validation([{ loc: ["body", "draft", "title"], msg: "标题不能为空" }]);
  const body = input.draft.body ?? "";
  if (!body.trim()) throw errors.validation([{ loc: ["body", "draft", "body"], msg: "正文不能为空" }]);
  if (!row.selected_path) {
    throw errors.validation([{ loc: ["body", "path"], msg: "请先选择要导入的 Markdown" }]);
  }

  const prepared: PreparedFile[] = [];
  try {
    // 预览已记录全部实体附件。提交只针对最终正文重新匹配，不再遍历目录或解析其他 Markdown。
    const files = await db
      .selectFrom("import_assets")
      .select(["path as relPath", "size"])
      .where("import_id", "=", importId)
      .where("state", "in", ["matched", "unreferenced", "unsupported"])
      .execute();
    const { assets, referencePaths, missingCount } = resolveAssets(
      files, row.selected_path, body, getContext().config.allowedExtensions
    );
    if (missingCount > 0) {
      throw errors.validation([{
        loc: ["body", "draft", "body"],
        msg: `正文中有 ${missingCount} 个无法导入的资源，请修正引用或补齐压缩包`
      }]);
    }
    const includeUnreferenced = new Set((input.includeUnreferencedPaths ?? []).map(normalizeRef));
    const byPath = new Map(assets.map(asset => [asset.path, asset]));
    for (const assetPath of includeUnreferenced) {
      const asset = byPath.get(assetPath);
      if (!asset || (asset.state !== "unreferenced" && asset.state !== "matched")) {
        throw errors.validation([{ loc: ["body", "includeUnreferencedPaths"], msg: `${assetPath} 不在导入包中或当前不可导入` }]);
      }
    }

    // 先暂存所有附件。预览目录保持可重试，数据库事务中只需原子移动已校验文件。
    const mapping = new Map<string, string>();
    for (const asset of assets) {
      if (asset.state !== "matched" && !includeUnreferenced.has(asset.path)) continue;
      const file = await prepareFileRecord({
        originalName: asset.name,
        displayName: asset.name,
        description: null,
        visibility: "private",
        data: path.join(row.temp_dir, asset.path)
      });
      prepared.push(file);
      mapping.set(asset.path, file.record.id);
    }
    const rewrittenBody = replaceRefs(body, mapping, referencePaths);
    let desiredId = input.draft.id;
    if (input.mode === "create" && desiredId === undefined) {
      const header = await readMarkdownHeader(path.join(row.temp_dir, row.selected_path));
      desiredId = String(draftFromMarkdown(header).draft?.id ?? "");
    }
    const result = await withStorageTransaction(db, async (trx, cleanup) => {
      // 预览期间允许重新选稿、放弃或过期。仅当状态和选稿与暂存前一致才提交。
      const claimed = await trx
        .updateTable("imports")
        .set({ status: "committed", updated_at: new Date() })
        .where("id", "=", importId)
        .where("status", "=", "open")
        .where("expires_at", ">", new Date())
        .where("selected_path", "=", row.selected_path)
        .executeTakeFirst();
      if (!claimed.numUpdatedRows) throw errors.importExpired();
      for (const file of prepared) await insertPreparedFile(trx, cleanup, actor, file);

      const draft: DraftFields = {
        title,
        body: rewrittenBody,
        summary: input.draft.summary ?? null,
        category: input.draft.category ?? null,
        tags: input.draft.tags ?? null,
        date: input.draft.date ?? null,
        updated: input.draft.updated ?? null,
        mood: input.draft.mood ?? null,
        place: input.draft.place ?? null
      };
      let articleId: string;
      let preservedVersion: string | null = null;
      let action: DraftWrite;
      if (input.mode === "update") {
        const { targetId, baseRevision } = importUpdateTarget(input);
        const current = await getArticleRow(trx, res, targetId, true);
        if (current.revision !== baseRevision || (job && current.created_at.toISOString() !== job.targetCreatedAt)) {
          throw errors.revisionConflict(current.revision);
        }
        preservedVersion = String(await insertVersion(trx, current, "import", actor.userId));
        articleId = targetId;
        draft.date ??= current.date;
        draft.updated ??= current.updated;
        action = { baseRevision: current.revision };
      } else {
        articleId = normalizeId(desiredId?.trim() || slugify(title, res));
        if (!isValidId(articleId)) {
          throw errors.validation([{ loc: ["body", "draft", "id"], msg: "文章 ID 不合法" }]);
        }
        action = { createdBy: actor.userId };
      }
      const { linkedAssets } = await writeDraft(trx, res, articleId, draft, action);
      await persistAssetRows(trx, importId, assets, mapping);
      const createdAssets = prepared.length;
      await writeAudit(trx, {
        actorUserId: actor.userId,
        action: "import.commit",
        resourceType: "article",
        resourceId: articleId,
        after: { mode: input.mode, createdAssets, title },
        ipHash: actor.ipHash
      });

      const committed = { articleId, title, createdAssets, linkedAssets, preservedVersion };
      // 队列的完成状态与工作稿同时提交，进程在提交后退出也不会重做导入。
      await job?.complete(trx, committed);
      return committed;
    });
    await cleanupImportDirectory(db, row);
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      // 并发提交或放弃可能在暂存途中清理源目录。
      await loadOwnedImport(db, importId, actor);
    }
    throw error;
  } finally {
    await Promise.all(prepared.map(file => discardStagedFile(file.stagingPath)));
  }
}

/** 事务提交后尝试清理。清理失败时保留 cleaned_at 为空，供维护任务重试。 */
async function cleanupImportDirectory(db: Db, row: Pick<ImportRow, "id" | "temp_dir">): Promise<boolean> {
  const { config, logger } = getContext();
  try {
    const target = checkedPreviewDirectory(config, row);
    await rm(target, { recursive: true, force: true });
    const updated = await db
      .updateTable("imports")
      .set({ cleaned_at: new Date() })
      .where("id", "=", row.id)
      .where("status", "!=", "open")
      .where("cleaned_at", "is", null)
      .executeTakeFirst();
    return Boolean(updated.numUpdatedRows);
  } catch (error) {
    logger.error({ err: error, importId: row.id }, "清理导入目录失败，维护任务将重试");
    return false;
  }
}

export async function discardImport(db: Db, actor: Actor, importId: string): Promise<void> {
  const row = await selectImport(db, importId);
  if (!row) return;
  if (row.user_id !== actor.userId) throw errors.forbidden("这个导入任务不属于当前账号");
  const deleted = await db
    .updateTable("imports")
    .set({ status: "deleted", updated_at: new Date() })
    .where("id", "=", importId)
    .where("status", "=", "open")
    .executeTakeFirst();
  if (deleted.numUpdatedRows) await cleanupImportDirectory(db, row);
}

export async function cleanupExpiredImports(db: Db): Promise<number> {
  await db
    .updateTable("imports")
    .set({ status: "deleted", updated_at: new Date() })
    .where("status", "=", "open")
    .where("expires_at", "<=", new Date())
    .execute();
  const rows = await db
    .selectFrom("imports")
    .select(["id", "temp_dir"])
    .where("status", "!=", "open")
    .where("cleaned_at", "is", null)
    .execute();
  let cleaned = 0;
  for (const row of rows) {
    if (await cleanupImportDirectory(db, row)) cleaned += 1;
  }
  return cleaned;
}
