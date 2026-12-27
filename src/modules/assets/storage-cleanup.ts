import { unlink } from "node:fs/promises";
import { sql } from "kysely";
import type { Db, Executor } from "../../db/index.js";
import { getContext } from "../../context.js";
import { listStorageIntents, removeStoredFile, tryLockStoragePath, type FileVisibility, type StorageIntent } from "./storage.js";

export interface StorageCleanupRequest {
  visibility: FileVisibility;
  storage_key: string;
  operation: string;
}

export async function persistStorageCleanups(
  exec: Executor,
  cleanups: readonly StorageCleanupRequest[]
): Promise<void> {
  if (cleanups.length === 0) return;
  const unique = new Map<string, StorageCleanupRequest>();
  for (const cleanup of cleanups) {
    unique.set(cleanup.visibility + ":" + cleanup.storage_key, cleanup);
  }
  await exec
    .insertInto("storage_cleanup")
    .values([...unique.values()])
    .onConflict(oc => oc.columns(["visibility", "storage_key"]).doNothing())
    .execute();
}

/** 每次写入有独立标记。另一实例可能已收尾同一标记，删除失败也不能改变已提交的业务结果。 */
export async function clearStorageIntents(intents: readonly StorageIntent[]): Promise<number> {
  let cleared = 0;
  for (const intent of intents) {
    try {
      await unlink(intent.markerPath);
      cleared += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      getContext().logger.error({ err: error, markerPath: intent.markerPath }, "清除文件写入标记失败，维护任务将重试");
    }
  }
  return cleared;
}

/**
 * 仅从暂存区读取本服务的写入标记。跳过仍持有路径锁的写入方，先提交清理任务
 * 再移除标记。真正删除由 retryStorageCleanups 重新加锁并核对当前数据库所有权。
 */
export async function recoverStorageIntents(db: Db): Promise<number> {
  const intents = await listStorageIntents(getContext().config);
  let recovered = 0;
  for (let offset = 0; offset < intents.length; offset += 32) {
    const batch = intents.slice(offset, offset + 32);
    const persisted = await db.transaction().execute(async trx => {
      const ready: StorageIntent[] = [];
      for (const intent of batch) {
        if (await tryLockStoragePath(trx, intent.visibility, intent.storageKey)) ready.push(intent);
      }
      await persistStorageCleanups(trx, ready.map(intent => ({
        visibility: intent.visibility,
        storage_key: intent.storageKey,
        operation: "file.recover"
      })));
      return ready;
    });
    recovered += await clearStorageIntents(persisted);
  }
  return recovered;
}

/**
 * 写入方先锁文件行再锁目标路径，清理方只尝试锁路径，避免与正在写入同一任务的事务相互等待。
 * 按可见范围和文件名一起核对所有权，切换范围后旧目录的同名文件仍需清除。
 */
export async function retryStorageCleanups(db: Db, batchSize = 32, storageKeys?: string[]): Promise<number> {
  const { config, logger } = getContext();
  return db.transaction().execute(async trx => {
    // backup.sh 持有排他锁直到附件复制完成。指定路径的请求要等到能清除旧公开地址，
    // 定时任务则让出本轮。先获取备份锁，再锁队列行，避免等待期间阻塞其它事务入队。
    if (storageKeys?.length) {
      await sql`select pg_advisory_xact_lock_shared(42797, 2)`.execute(trx);
    } else {
      const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock_shared(42797, 2) as acquired`.execute(trx);
      if (!lock.rows[0]?.acquired) return 0;
    }
    let query = trx.selectFrom("storage_cleanup").selectAll();
    if (storageKeys?.length) query = query.where("storage_key", "in", storageKeys);
    const jobs = await query
      .orderBy("updated_at", "asc")
      .orderBy("id", "asc")
      .forUpdate()
      .skipLocked()
      .limit(batchSize)
      .execute();

    let removed = 0;
    for (const job of jobs) {
      if (!await tryLockStoragePath(trx, job.visibility, job.storage_key)) continue;

      const owner = await trx
        .selectFrom("files")
        .select("id")
        .where("storage_key", "=", job.storage_key)
        .where("visibility", "=", job.visibility)
        .executeTakeFirst();
      if (!owner) {
        try {
          await removeStoredFile(config, job.visibility, job.storage_key);
          removed += 1;
        } catch (error) {
          await trx
            .updateTable("storage_cleanup")
            .set({ attempts: job.attempts + 1, updated_at: new Date() })
            .where("id", "=", job.id)
            .execute();
          logger.error({ err: error, job }, "清理存储文件失败，维护任务将重试");
          continue;
        }
      }
      await trx.deleteFrom("storage_cleanup").where("id", "=", job.id).execute();
    }
    return removed;
  });
}
