import { lstat, readdir, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { sql } from "kysely";
import type { AppConfig } from "../../config.js";
import { getContext } from "../../context.js";
import type { Db, Executor } from "../../db/index.js";
import { randomId } from "../../lib/crypto.js";

const uploadName = /^\.upload-([1-9]\d{0,9})-([a-f0-9]{24})$/;
const previewName = /^\.preview-([1-9]\d{0,9})-([a-f0-9]{24})$/;
const gracePeriodMs = 15 * 60_000;

export function stagingDir(config: AppConfig): string {
  return path.join(config.uploadRoot, ".staging");
}

export function newStagingPath(config: AppConfig): string {
  return path.join(stagingDir(config), ".upload-" + process.pid + "-" + randomId(12));
}

export function newPreviewDirectory(config: AppConfig, id: string): string {
  return path.join(config.importRoot, ".preview-" + process.pid + "-" + id);
}

/** 旧版目录名仅含导入 ID。两种布局都只允许删除导入根目录下与记录匹配的直接子目录。 */
export function checkedPreviewDirectory(config: AppConfig, row: { id: string; temp_dir: string }): string {
  const content = path.resolve(row.temp_dir);
  const target = path.dirname(content);
  const name = path.basename(target);
  const matches = name === row.id || previewName.exec(name)?.[2] === row.id;
  if (!matches || path.dirname(target) !== path.resolve(config.importRoot) || path.basename(content) !== "content") {
    throw new Error("导入临时目录与任务 ID 不匹配");
  }
  return target;
}

/** 单机服务与维护任务共用 PID 命名空间。探测失败、无权探测或 PID 被重用时都保留文件。 */
function processExited(pid: number): boolean {
  if (pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

interface StagedEntry {
  kind: "upload" | "preview";
  target: string;
  id: string;
}

async function abandonedEntries(root: string, kind: StagedEntry["kind"]): Promise<StagedEntry[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const pattern = kind === "upload" ? uploadName : previewName;
  const cutoff = Date.now() - gracePeriodMs;
  const exited = new Map<number, boolean>();
  const abandoned: StagedEntry[] = [];
  for (const entry of entries) {
    const match = pattern.exec(entry.name);
    if (!match || (kind === "upload" ? !entry.isFile() : !entry.isDirectory())) continue;
    const pid = Number(match[1]);
    if (!exited.has(pid)) exited.set(pid, processExited(pid));
    if (!exited.get(pid)) continue;
    const target = path.join(root, entry.name);
    try {
      const info = await lstat(target);
      if (!info.isSymbolicLink() && info.mtimeMs <= cutoff) abandoned.push({ kind, target, id: match[2] });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        getContext().logger.error({ err: error, target }, "无法确认暂存路径，维护任务将重试");
      }
    }
  }
  return abandoned;
}

// 只在预览入库的短事务内加共享锁。恢复方必须等数据库确定最后一次提交的结果。
export async function lockPreviewRegistration(trx: Executor): Promise<void> {
  await sql`select pg_advisory_xact_lock_shared(42797, 3)`.execute(trx);
}

async function unregisteredPreviews(db: Db, entries: StagedEntry[], waitForRegistration = false): Promise<StagedEntry[]> {
  if (!entries.length) return [];
  return db.transaction().execute(async trx => {
    if (waitForRegistration) {
      await sql`select pg_advisory_xact_lock(42797, 3)`.execute(trx);
    } else {
      const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(42797, 3) as acquired`.execute(trx);
      if (!lock.rows[0]?.acquired) return [];
    }
    const ids = entries.map(entry => entry.id);
    const rows = await trx.selectFrom("imports")
      .select("id")
      .where("id", "=", sql<string>`any(${ids}::text[])`)
      .execute();
    const registered = new Set(rows.map(row => row.id));
    return entries.filter(entry => !registered.has(entry.id));
  });
}

/** 提交结果不明时通过另一事务检查归属。无法确认的目录保留到维护时再处理。 */
export async function discardFailedPreview(db: Db, id: string): Promise<void> {
  const target = newPreviewDirectory(getContext().config, id);
  const unowned = await unregisteredPreviews(db, [{ kind: "preview", id, target }], true);
  if (unowned.length) await rm(target, { recursive: true, force: true });
}

/** 只回收进程在创建写入标记或登记导入任务前中断的暂存内容。 */
export async function recoverAbandonedStaging(db: Db): Promise<number> {
  const { config, logger } = getContext();
  const uploads = await abandonedEntries(stagingDir(config), "upload");
  const previews = await unregisteredPreviews(db, await abandonedEntries(config.importRoot, "preview"));
  let removed = 0;
  for (const { kind, target } of [...uploads, ...previews]) {
    try {
      if (kind === "preview") await rm(target, { recursive: true });
      else await unlink(target);
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.error({ err: error, target }, "回收中断的暂存操作失败，维护任务将重试");
      }
    }
  }
  return removed;
}
