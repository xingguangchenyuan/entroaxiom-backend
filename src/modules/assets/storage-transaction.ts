import type { Db, Executor } from "../../db/index.js";
import { getContext } from "../../context.js";
import type { FileVisibility, StorageIntent } from "./storage.js";
import { clearStorageIntents, persistStorageCleanups, retryStorageCleanups, type StorageCleanupRequest } from "./storage-cleanup.js";

export interface StorageTransactionCleanup {
  created(intent: StorageIntent, operation: string): void;
  deleteAfterCommit(visibility: FileVisibility, storageKey: string, operation: string): void;
}

/** 先处理本次变更的路径，避免积压的旧任务推迟公开文件下线。 */
async function cleanPaths(db: Db, files: StorageCleanupRequest[]): Promise<void> {
  const keys = [...new Set(files.map(file => file.storage_key))];
  for (let index = 0; index < keys.length; index += 16) {
    await retryStorageCleanups(db, 32, keys.slice(index, index + 16));
  }
}

/**
 * 旧文件的删除请求与业务变更一起提交。回滚或提交结果不确定时，把新建文件
 * 交给同一队列复核所有权，避免误删已成功提交或被并发发布复用的文件。
 */
export async function withStorageTransaction<T>(
  db: Db,
  work: (trx: Executor, cleanup: StorageTransactionCleanup) => Promise<T>
): Promise<T> {
  const createdFiles: StorageCleanupRequest[] = [];
  const intents: StorageIntent[] = [];
  const staleFiles: StorageCleanupRequest[] = [];
  const cleanup: StorageTransactionCleanup = {
    created: (intent, operation) => {
      intents.push(intent);
      createdFiles.push({ visibility: intent.visibility, storage_key: intent.storageKey, operation });
    },
    deleteAfterCommit: (visibility, storageKey, operation) =>
      staleFiles.push({ visibility, storage_key: storageKey, operation })
  };

  let result: T;
  try {
    result = await db.transaction().execute(async trx => {
      const value = await work(trx, cleanup);
      await persistStorageCleanups(trx, staleFiles);
      return value;
    });
  } catch (error) {
    if (createdFiles.length) {
      try {
        await persistStorageCleanups(db, createdFiles);
        await clearStorageIntents(intents);
        await cleanPaths(db, createdFiles);
      } catch (cleanupError) {
        getContext().logger.error({ err: cleanupError, createdFiles }, "文件事务状态待核实，已保留相关文件");
      }
    }
    throw error;
  }

  await clearStorageIntents(intents);
  if (staleFiles.length) {
    await cleanPaths(db, staleFiles).catch(error => {
      getContext().logger.error({ err: error }, "已提交的文件删除请求将由维护任务重试");
    });
  }
  return result;
}
