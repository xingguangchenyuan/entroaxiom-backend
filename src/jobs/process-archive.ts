import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { getContext } from "../context.js";
import type { Executor } from "../db/index.js";
import { errors } from "../http/errors.js";
import {
  completeArchive, failArchive, jobFile, removeArtifact, renewLease, type ArchiveRequest, type Job
} from "../modules/imports/queue.js";
import { exportArticle } from "../modules/imports/export.js";
import { commitImport, createPreview } from "../modules/imports/import.js";

/** 任务结果和导入写操作使用同一事务，导出文件则在流完整关闭后才可供下载。 */
export async function processArchive(job: Job, stopWorker?: () => never): Promise<void> {
  const { db, logger } = getContext();
  const actor = { userId: job.user_id, ipHash: job.ip_hash };
  const request = job.payload as ArchiveRequest;
  let finishing = false;
  const complete = (trx: Executor, result: unknown) => {
    finishing = true;
    return completeArchive(trx, job, result);
  };
  const abort = new AbortController();
  let renewing = false;
  const heartbeat = setInterval(async () => {
    if (renewing || finishing || abort.signal.aborted) return;
    renewing = true;
    try {
      const owned = await renewLease(db, job);
      if (!owned && !finishing) {
        abort.abort();
        // ZIP 流可直接中止。独立导入进程等待行锁时，通过退出让数据库回滚并释放队列。
        if (request.kind !== "export") stopWorker?.();
      }
    } catch (error) {
      logger.error({ err: error, jobId: job.id }, "任务续期失败");
    } finally {
      renewing = false;
    }
  }, 15_000);
  heartbeat.unref();
  try {
    const user = await db.selectFrom("users").select("id")
      .where("id", "=", actor.userId).where("disabled_at", "is", null).executeTakeFirst();
    if (!user) throw errors.forbidden();
    if (request.kind === "preview") {
      await createPreview(db, actor, {
        res: request.res, filename: request.filename, data: jobFile(job)
      }, complete);
      await removeArtifact(jobFile(job));
    } else if (request.kind === "commit") {
      await commitImport(db, actor, request.importId, request.input, {
        selectedPath: request.selectedPath, targetCreatedAt: request.targetCreatedAt, complete
      });
    } else {
      const file = await exportArticle(db, request.res, request.id, { source: request.source, format: "zip" }, request);
      const target = createWriteStream(jobFile(job), { flags: "wx", mode: 0o600 });
      await pipeline(file.body, target, { signal: abort.signal });
      await complete(db, { filename: file.filename, size: target.bytesWritten });
    }
  } catch (error) {
    await failArchive(db, job, error);
  } finally {
    clearInterval(heartbeat);
  }
}
