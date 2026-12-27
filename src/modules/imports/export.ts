import { stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import { packArchive } from "../../jobs/archive.js";
import type { Db } from "../../db/index.js";
import { errors } from "../../http/errors.js";
import { publicUrlFor } from "../../http/serialize.js";
import { buildFrontmatter } from "../../lib/frontmatter.js";
import { extractAssetIds } from "../../lib/markdown.js";
import { extensionOf, sanitizeFileName } from "../../lib/mime.js";
import { getArticleRow } from "../content/articles.js";
import { storedPath } from "../assets/storage.js";
import { getContext } from "../../context.js";
import type { ContentRes } from "../../db/types.js";

export interface ExportFile {
  filename: string;
  contentType: string;
  body: Buffer | Readable;
}

interface ExportAsset {
  id: string;
  name: string;
  kind: string;
  size: number;
  path: string | null;
  url: string;
}

function uniqueName(used: Set<string>, raw: string, ext: string): string {
  const clean = sanitizeFileName(raw);
  const base = extensionOf(clean) === ext ? clean : clean + "." + ext;
  const dot = base.lastIndexOf(".");
  let name = base;
  for (let suffix = 2; used.has(name.toLowerCase()); suffix++) {
    name = base.slice(0, dot) + "-" + suffix + base.slice(dot);
  }
  used.add(name.toLowerCase());
  return name;
}

/** 一次读取附件元数据，按正文顺序生成包内文件名。 */
async function loadAssets(db: Db, ids: string[]): Promise<ExportAsset[]> {
  if (!ids.length) return [];
  const rows = await db
    .selectFrom("files")
    .select(["id", "name", "ext", "kind", "size", "visibility", "storage_key"])
    .where("id", "in", ids)
    .where("deleted_at", "is", null)
    .execute();
  const byId = new Map(rows.map(row => [row.id, row]));
  const used = new Set<string>();
  const assets: ExportAsset[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    const file = storedPath(getContext().config, row.visibility, row.storage_key);
    const info = await stat(file).catch(() => null);
    assets.push({
      id,
      name: uniqueName(used, row.name || id, row.ext),
      kind: row.kind,
      size: info?.size ?? Number(row.size),
      path: info?.isFile() ? file : null,
      url: publicUrlFor(row)
    });
  }
  return assets;
}

/**
 * 导出单篇：md 只含 frontmatter + 正文；zip 额外带 assets/ 与 README.txt。
 * 正文里的 `asset:<id>`（工作稿）或 /uploads/public/... （发布快照）都会改写成
 * 相对路径 `./assets/<文件名>`，导出的 md 才可能被重新导入。
 */
export async function exportArticle(
  db: Db,
  res: ContentRes,
  id: string,
  options: { source: "working" | "published"; format: "md" | "zip" },
  expected?: { revision: number; createdAt: string }
): Promise<ExportFile> {
  const row = await getArticleRow(db, res, id);
  if (expected && (expected.revision !== row.revision || expected.createdAt !== row.created_at.toISOString())) {
    throw errors.revisionConflict(row.revision);
  }

  let title = row.title;
  let summary = row.summary;
  let category = row.category;
  let tags = row.tags;
  let date: string | null = row.date;
  let updated: string | null = row.updated;
  let mood: string | null = row.mood;
  let place: string | null = row.place;
  let rawBody = row.body;
  let usage: "working" | "published" = "working";
  let sourceLabel = "工作稿";

  if (options.source === "published") {
    if (row.status !== "published") throw errors.notPublished();
    const snapshot = await db
      .selectFrom("published_article_snapshots")
      .selectAll()
      .where("article_id", "=", id)
      .executeTakeFirst();
    if (!snapshot) throw errors.notPublished();
    if (expected && snapshot.published_revision !== row.published_revision) throw errors.revisionConflict(row.revision);
    const meta = (snapshot.public_meta ?? {}) as Record<string, unknown>;
    title = snapshot.public_title;
    summary = snapshot.public_summary;
    rawBody = snapshot.public_body;
    category = (meta.category as string | null) ?? null;
    tags = (meta.tags as string[] | null) ?? null;
    date = (meta.date as string | null) ?? null;
    updated = (meta.updated as string | null) ?? null;
    mood = (meta.mood as string | null) ?? null;
    place = (meta.place as string | null) ?? null;
    usage = "published";
    sourceLabel = "发布快照";
  }

  const frontmatter = buildFrontmatter({
    id: row.id,
    title,
    summary,
    category,
    tags,
    date,
    updated,
    ...(res === "essays" ? { mood, place } : {})
  });

  // 单文件 md 不带资源，此时把引用改写成 ./assets/ 只会得到一堆断链：
  // 工作稿保留 asset: 引用、已发布稿保留公开 URL，两种都能被编辑器与再导入识别。
  if (options.format === "md") {
    const body = rawBody.replace(/\r\n/g, "\n").trimEnd();
    return {
      filename: `${row.id}.md`,
      contentType: "text/markdown; charset=utf-8",
      body: Buffer.from(`${frontmatter}\n${body}\n`, "utf8")
    };
  }

  const urlPattern = /\/uploads\/public\/([A-Za-z0-9_-]+)\.([A-Za-z0-9]+)/g;
  const ids = usage === "working"
    ? extractAssetIds(rawBody)
    : [...new Set([...rawBody.matchAll(urlPattern)].map(match => match[1]))];
  const assets = await loadAssets(db, ids);
  const paths = new Map<string, string>();
  for (const asset of assets) {
    const key = usage === "working" ? "asset:" + asset.id : asset.url;
    const name = encodeURIComponent(asset.name).replaceAll("(", "%28").replaceAll(")", "%29");
    paths.set(key, "./assets/" + name);
  }
  const pattern = usage === "working" ? /asset:[A-Za-z0-9_-]+/g : urlPattern;
  const body = rawBody.replace(pattern, match => paths.get(match) ?? match);
  const markdown = `${frontmatter}\n${body.replace(/\r\n/g, "\n").trimEnd()}\n`;

  const files = [];
  const manifest: string[] = [
    "ENTROAXIOM 导出包",
    "",
    `内容：${res} / ${row.id}`,
    `标题：${title}`,
    `来源：${sourceLabel}`,
    `导出时间：${new Date().toISOString()}`,
    "",
    "文件：",
    `- ${row.id}.md  正文（含 frontmatter）`
  ];
  for (const asset of assets) {
    const entryName = `assets/${asset.name}`;
    if (asset.path) {
      files.push({ path: asset.path, name: entryName });
      manifest.push(`- ${entryName}  文件 ID=${asset.id}  类型=${asset.kind}  大小=${asset.size} 字节`);
    } else {
      manifest.push(`- ${entryName}  （物理文件缺失，未打包）文件 ID=${asset.id}`);
    }
  }
  manifest.push(
    "",
    "恢复说明：",
    "1. 把 assets/ 与 .md 放在同一目录后，正文里的 ./assets/ 引用即可正常显示；",
    "2. 重新导入时，正文的相对路径会按文件名匹配到压缩包里的资源；",
    "3. 导入只会生成工作稿，不会自动发布。"
  );

  return {
    filename: `${row.id}.zip`,
    contentType: "application/zip",
    body: packArchive({ filename: row.id + ".md", markdown, files, manifest: manifest.join("\n") + "\n" })
  };
}
