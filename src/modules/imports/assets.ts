import path from "node:path";
import { BLOCKED_EXTENSIONS, describeExtension, extensionOf } from "../../lib/mime.js";

export const MARKDOWN_EXTENSIONS = new Set(["md", "markdown"]);

type AssetState = "matched" | "unreferenced" | "missing" | "ambiguous" | "unsupported";

export interface ImportAssetView {
  path: string;
  name: string;
  kind: string;
  size: number;
  referenced: boolean;
  state: AssetState;
  candidates?: string[];
  note?: string;
}

export interface ImportWarning {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  path?: string;
}

export interface ImportFile {
  relPath: string;
  size: number;
}

/**
 * 把正文里的相对引用解析成"相对压缩包根"的路径。
 *
 * 预览阶段是按选中 md 所在目录解析的（notes/article.md 里的 assets/a.png
 * 指向 notes/assets/a.png），提交阶段必须用同一个函数算映射键，
 * 否则两边对不上，资源识别成功但正文里还是相对路径。
 */
function resolveLocalRef(markdownDir: string, ref: string): string {
  if (!markdownDir || markdownDir === ".") return ref;
  const resolved = path.posix.normalize(path.posix.join(markdownDir, ref));
  // 越出压缩包根（多余的 ../）一律不认，避免把包外路径当成包内资源。
  if (resolved.startsWith("..")) return ref;
  return resolved;
}

export function normalizeRef(raw: string): string {
  let value = raw.trim();
  try {
    value = decodeURIComponent(value);
  } catch {
    /* 保留原样 */
  }
  value = value.replace(/^\.\//, "").replace(/^\/+/, "");
  return path.posix.normalize(value);
}

const markdownLink = /(!?\[[^\]]*\]\(\s*<?)([^)\s>]+)(>?(?:\s+"[^"]*")?\s*\))/g;

function localReference(target: string): string | undefined {
  if (!target || /^(https?:)?\/\//i.test(target) || target.startsWith("#") || target.startsWith("mailto:") || target.startsWith("asset:")) {
    return undefined;
  }
  return normalizeRef(target);
}

function extractRefs(body: string): Set<string> {
  const refs = new Set<string>();
  for (const match of body.matchAll(markdownLink)) {
    const ref = localReference(match[2]);
    if (ref) refs.add(ref);
  }
  return refs;
}

export function resolveAssets(
  files: ImportFile[], selectedPath: string | null, body: string, allowedExtensions: readonly string[]
) {
  const referencePaths = new Map<string, string>();
  const assets: ImportAssetView[] = [];
  const warnings: ImportWarning[] = [];
  let missingCount = 0;
  if (selectedPath) {
    const dir = path.posix.dirname(selectedPath);
    const refs = extractRefs(body);
    const assetFiles = files.filter(file => !MARKDOWN_EXTENSIONS.has(extensionOf(file.relPath)));
    const byBase = new Map<string, string[]>();
    for (const file of assetFiles) {
      const base = path.posix.basename(file.relPath);
      const matches = byBase.get(base);
      if (matches) matches.push(file.relPath);
      else byBase.set(base, [file.relPath]);
    }

    const paths = new Set(assetFiles.map(file => file.relPath));
    for (const ref of refs) {
      const resolved = resolveLocalRef(dir, ref);
      if (paths.has(resolved)) {
        referencePaths.set(ref, resolved);
        continue;
      }
      const byName = byBase.get(path.posix.basename(ref)) ?? [];
      if (byName.length === 1 && byName[0]) {
        referencePaths.set(ref, byName[0]);
        warnings.push({
          code: "ASSET_PATH_FIXED",
          severity: "info",
          message: `正文引用的 ${ref} 按文件名匹配到了 ${byName[0]}`,
          path: byName[0]
        });
        continue;
      }
      missingCount += 1;
      if (byName.length > 1) {
        assets.push({
          path: ref,
          name: path.posix.basename(ref),
          kind: describeExtension(extensionOf(ref)).kind,
          size: 0,
          referenced: true,
          state: "ambiguous",
          candidates: byName,
          note: "有多份同名文件，无法判断引用的是哪一份"
        });
        warnings.push({
          code: "ASSET_AMBIGUOUS",
          severity: "error",
          message: `正文引用的 ${ref} 在压缩包里有 ${byName.length} 个同名候选`,
          path: ref
        });
      } else {
        assets.push({
          path: ref,
          name: path.posix.basename(ref),
          kind: describeExtension(extensionOf(ref)).kind,
          size: 0,
          referenced: true,
          state: "missing",
          note: "正文引用了这个文件，但压缩包里没有"
        });
        warnings.push({
          code: "ASSET_MISSING",
          severity: "error",
          message: `正文引用的 ${ref} 在压缩包里找不到`,
          path: ref
        });
      }
    }

    const referencedPaths = new Set(referencePaths.values());
    for (const file of assetFiles) {
      const ext = extensionOf(file.relPath);
      const kind = describeExtension(ext).kind;
      const referenced = referencedPaths.has(file.relPath);
      if (kind === "archive" || BLOCKED_EXTENSIONS.has(ext) || !allowedExtensions.includes(ext)) {
        if (referenced) {
          missingCount += 1;
          warnings.push({ code: "ASSET_UNSUPPORTED", severity: "error", message: "不支持导入这种文件类型", path: file.relPath });
        }
        assets.push({
          path: file.relPath,
          name: path.posix.basename(file.relPath),
          kind,
          size: file.size,
          referenced,
          state: "unsupported",
          note: "不支持导入这种文件类型"
        });
        continue;
      }
      assets.push({
        path: file.relPath,
        name: path.posix.basename(file.relPath),
        kind,
        size: file.size,
        referenced,
        state: referenced ? "matched" : "unreferenced"
      });
    }
    assets.sort((a, b) => a.path.localeCompare(b.path));
  }

  return { assets, warnings, missingCount, referencePaths };
}

export function replaceRefs(body: string, mapping: Map<string, string>, referencePaths: Map<string, string>): string {
  return body.replace(markdownLink, (whole, prefix: string, target: string, suffix: string) => {
    const ref = localReference(target);
    if (!ref) return whole;
    // 复用预览解析出的完整路径，包括唯一同名文件匹配。
    const key = referencePaths.get(ref);
    const assetId = key && mapping.get(key);
    if (!assetId) return whole;
    return `${prefix}asset:${assetId}${suffix}`;
  });
}
