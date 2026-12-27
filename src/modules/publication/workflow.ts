import type { Db } from "../../db/index.js";
import { iso } from "../../http/serialize.js";
import type { Actor } from "../audit/write.js";
import { consumeCheck, createCheck, type CheckScope } from "./checks.js";
import type { RefOwner } from "../assets/references.js";
import type { StorageTransactionCleanup } from "../assets/storage-transaction.js";
import {
  applyAssetDecisions, buildAssetDecisionViews, loadAssets, resolvePublicUrl,
  type AssetInfo, type Visibility
} from "./assets.js";

export interface PublicationTarget {
  owner: RefOwner;
  targetId: string;
  published: boolean;
  /** 文章传入 Markdown，书架只传解析后的封面文件 ID，外部链接无需查库。 */
  assetSource: string | string[];
}

export type PublicationCheckInput = Pick<CheckScope, "action" | "baseRevision" | "targetVisibility">;

export interface PublishInput {
  baseRevision: number;
  checkId: string;
  assetDecisions?: Array<{ fileId: string; decision: string }>;
  targetVisibility?: Visibility | null;
}

export interface VisibilityInput {
  visibility: Visibility;
  baseRevision: number;
  checkId: string;
}

export interface CheckItem {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  fileIds?: string[];
}

export function checkItem(
  code: string,
  severity: "info" | "warning" | "error",
  message: string,
  fileIds?: string[]
): CheckItem {
  return fileIds ? { code, severity, message, fileIds } : { code, severity, message };
}

function checkScope(
  actor: Actor,
  target: PublicationTarget,
  input: PublicationCheckInput,
  assets: AssetInfo[]
): CheckScope {
  return {
    userId: actor.userId,
    subjectType: target.owner === "shelf" ? "shelf" : "article",
    subjectId: target.targetId,
    action: input.action,
    targetVisibility: input.targetVisibility,
    baseRevision: input.baseRevision,
    privateAssetIds: assets.filter(asset => asset.visibility === "private").map(asset => asset.fileId)
  };
}

/** 调用方在同一事务内锁住待检查的条目，防止删除重建后遗留旧凭据。 */
export async function createPublicationCheck(
  trx: Db,
  actor: Actor,
  target: PublicationTarget,
  input: PublicationCheckInput,
  draftChecks: CheckItem[]
) {
  const { assets, dangling } = await loadAssets(trx, target.assetSource);
  const scope = checkScope(actor, target, input, assets);
  // 撤下现有公开快照不依赖工作稿是否可发布。凭据仍绑定版本、目标和私密文件集合。
  const hiding = target.published && input.action === "visibility" && input.targetVisibility === "private";
  const checks = hiding ? [] : [...draftChecks];
  if (!hiding && dangling.length) {
    checks.push(target.owner === "shelf"
      ? checkItem("DANGLING_COVER", "error", "封面引用的文件已不存在", dangling)
      : checkItem("DANGLING_REF", "error", "正文引用了已不存在的文件", dangling));
  }
  if (!hiding && scope.privateAssetIds.length) {
    const message = target.owner === "shelf"
      ? "封面是私密文件，发布前需要决定处理方式"
      : "正文引用了私密文件，发布时需要决定处理方式";
    checks.push(checkItem("PRIVATE_ASSET", "warning", message, scope.privateAssetIds));
  }
  const assetDecisions = input.action === "publish" ? await buildAssetDecisionViews(trx, assets, target) : [];
  const created = await createCheck(trx, scope, checks);
  return {
    checkId: created.checkId,
    expiresAt: iso(created.expiresAt),
    action: input.action,
    targetVisibility: input.targetVisibility,
    checks,
    assetDecisions,
    canProceed: checks.every(check => check.severity !== "error")
  };
}

/** 只有发布会锁定并处置附件。校验、凭据消费和快照落库在同一事务中。 */
export async function publishAssets(
  trx: Db,
  actor: Actor,
  target: PublicationTarget,
  input: PublishInput,
  cleanup: StorageTransactionCleanup
) {
  const { assets } = await loadAssets(trx, target.assetSource, true);
  const scope = checkScope(actor, target, {
    action: "publish", baseRevision: input.baseRevision, targetVisibility: input.targetVisibility ?? null
  }, assets);
  await consumeCheck(trx, { ...scope, checkId: input.checkId });
  const { resolved } = await applyAssetDecisions(trx, actor, assets, input.assetDecisions, {
    cleanup,
    unknownFileMessage: target.owner === "shelf" ? fileId => `该文件不是本条目的封面：${fileId}` : undefined
  });
  return {
    publicUrl: (fileId: string) => resolvePublicUrl(resolved.get(fileId)),
    publishedFileIds: [...resolved.values()].filter(asset => asset.isPublic).map(asset => asset.finalId)
  };
}

export async function consumeVisibilityCheck(
  trx: Db,
  actor: Actor,
  target: PublicationTarget,
  input: VisibilityInput
): Promise<void> {
  const { assets } = await loadAssets(trx, target.assetSource);
  const scope = checkScope(actor, target, {
    action: "visibility", baseRevision: input.baseRevision, targetVisibility: input.visibility
  }, assets);
  await consumeCheck(trx, { ...scope, checkId: input.checkId });
}
