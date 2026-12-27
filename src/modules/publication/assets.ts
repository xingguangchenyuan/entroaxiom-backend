import type { Db } from "../../db/index.js";
import { errors } from "../../http/errors.js";
import { publicUrlFor } from "../../http/serialize.js";
import { extractAssetIds } from "../../lib/markdown.js";
import type { Actor } from "../audit/write.js";
import { copyFileForPublish, makeFilePublic } from "../assets/files.js";
import type { RefOwner } from "../assets/references.js";
import type { StorageTransactionCleanup } from "../assets/storage-transaction.js";

export type Visibility = "public" | "private";
export type Decision = "keep-private" | "copy-public" | "make-public";

export interface AssetInfo {
  fileId: string;
  name: string;
  kind: string;
  size: number;
  ext: string;
  visibility: Visibility;
}

export interface ResolvedAsset {
  finalId: string;
  ext: string;
  isPublic: boolean;
}

export interface AssetDecisionView {
  fileId: string;
  name: string;
  kind: string;
  visibility: Visibility;
  options: Decision[];
  sharedWithPrivate: boolean;
  reason: string | null;
}

/** 读取发布资源并在发布事务中按主键顺序锁住文件及其公开副本。 */
export async function loadAssets(
  exec: Db,
  source: string | string[],
  lockForUpdate = false
): Promise<{ assets: AssetInfo[]; dangling: string[] }> {
  const ids = typeof source === "string" ? extractAssetIds(source) : source;
  if (ids.length === 0) return { assets: [], dangling: [] };
  const lockIds = lockForUpdate ? [...ids, ...ids.map(id => `${id}-pub`)] : ids;
  const query = exec
    .selectFrom("files")
    .select(["id", "name", "kind", "size", "ext", "visibility"])
    .where("id", "in", lockIds)
    .where("status", "=", "ready")
    .where("deleted_at", "is", null);
  const rows = lockForUpdate
    ? await query.orderBy("id").forUpdate().execute()
    : await query.execute();
  const requested = new Set(ids);
  const found = new Set(rows.map(row => row.id));
  const dangling = ids.filter(id => !found.has(id));
  if (lockForUpdate && dangling.length) throw errors.checkMismatch("引用的文件已变化，请重新预检");
  return {
    assets: rows.filter(row => requested.has(row.id)).map(row => ({
      fileId: row.id,
      name: row.name,
      kind: row.kind,
      size: Number(row.size),
      ext: row.ext,
      visibility: row.visibility
    })),
    dangling
  };
}

export async function buildAssetDecisionViews(
  exec: Db,
  assets: AssetInfo[],
  exclude: { owner: RefOwner; targetId: string }
): Promise<AssetDecisionView[]> {
  const privateAssets = assets.filter(asset => asset.visibility === "private");
  if (privateAssets.length === 0) return [];
  const rows = await exec
    .selectFrom("file_references")
    .select("file_id")
    .distinct()
    .where("file_id", "in", privateAssets.map(asset => asset.fileId))
    .where("is_public", "=", false)
    .where("usage", "!=", "published")
    .where(eb => eb.or([eb("owner", "!=", exclude.owner), eb("target_id", "!=", exclude.targetId)]))
    .execute();
  const sharedIds = new Set(rows.map(row => row.file_id));
  return privateAssets.map(asset => {
    const shared = sharedIds.has(asset.fileId);
    const sharedReason = shared
      ? "这个文件同时被其它未公开内容引用，建议使用 copy-public 生成副本，避免一处公开影响别处。"
      : "这个文件当前是私密状态，发布前需要决定公开方式。";
    return {
      fileId: asset.fileId,
      name: asset.name,
      kind: asset.kind,
      visibility: "private",
      options: ["keep-private", "copy-public", "make-public"],
      sharedWithPrivate: shared,
      reason: sharedReason
    };
  });
}

/**
 * 执行站长的资源决策，将原件 ID 映射到最终公开地址信息。
 * 未给决策的私密资源一律按 keep-private 处理：宁可出现占位符，也不悄悄公开。
 */
export interface AssetDecisionOutcome {
  resolved: Map<string, ResolvedAsset>;
}

export async function applyAssetDecisions(
  exec: Db,
  actor: Actor,
  assets: AssetInfo[],
  decisions: Array<{ fileId: string; decision: string }> | undefined,
  options: {
    unknownFileMessage?: (fileId: string) => string;
    cleanup: StorageTransactionCleanup;
  }
): Promise<AssetDecisionOutcome> {
  const unknownFileMessage =
    options.unknownFileMessage ?? ((fileId: string) => `正文未引用该文件：${fileId}`);
  const byId = new Map<string, string>();
  for (const decision of decisions ?? []) {
    if (!["keep-private", "copy-public", "make-public"].includes(decision.decision)) {
      throw errors.validation([
        { loc: ["body", "assetDecisions"], msg: `未知的资源处理方式：${decision.decision}` }
      ]);
    }
    // 同一个 fileId 出现两次时拒绝而不是"后者覆盖"：两种决策同时生效会让
    // 磁盘上出现多份副本或半公开状态，宁可报错让前端修正。
    if (byId.has(decision.fileId)) {
      throw errors.validation([
        { loc: ["body", "assetDecisions"], msg: `同一个文件出现了多条处理决策：${decision.fileId}` }
      ]);
    }
    byId.set(decision.fileId, decision.decision);
  }

  const known = new Set(assets.map(asset => asset.fileId));
  for (const fileId of byId.keys()) {
    if (!known.has(fileId)) {
      throw errors.validation([{ loc: ["body", "assetDecisions"], msg: unknownFileMessage(fileId) }]);
    }
  }

  const resolved = new Map<string, ResolvedAsset>();
  for (const asset of assets) {
    if (asset.visibility === "public") {
      resolved.set(asset.fileId, { finalId: asset.fileId, ext: asset.ext, isPublic: true });
      continue;
    }
    const decision = byId.get(asset.fileId) ?? "keep-private";
    if (decision === "make-public") {
      await makeFilePublic(exec, actor, asset.fileId, options.cleanup);
      resolved.set(asset.fileId, { finalId: asset.fileId, ext: asset.ext, isPublic: true });
    } else if (decision === "copy-public") {
      const copyId = await copyFileForPublish(exec, actor, asset.fileId, options.cleanup);
      resolved.set(asset.fileId, { finalId: copyId, ext: asset.ext, isPublic: true });
    } else {
      resolved.set(asset.fileId, { finalId: asset.fileId, ext: asset.ext, isPublic: false });
    }
  }
  return { resolved };
}

export function resolvePublicUrl(resolved: ResolvedAsset | undefined): string | null {
  if (!resolved || !resolved.isPublic) return null;
  return publicUrlFor({ id: resolved.finalId, ext: resolved.ext });
}
