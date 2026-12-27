import { fork } from "node:child_process";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config.js";
import { runWithContext } from "../context.js";
import { AppError, errors } from "../http/errors.js";
import { claimArchive, failArchive, pendingArchives, type Job } from "../modules/imports/queue.js";
import { processArchive } from "./process-archive.js";

async function runWorker(config: AppConfig, job: Job): Promise<void> {
  // 本地 PGlite 仅允许一个客户端。复用当前连接池，压缩与解压仍在独立进程运行。
  if (!config.isProduction && config.pgPoolMax === 1) return processArchive(job);
  const source = import.meta.url.endsWith(".ts");
  const worker = new URL(source ? "./queue-worker.ts" : "./queue-worker.js", import.meta.url);
  const child = fork(worker, {
    execArgv: ["--max-old-space-size=256", ...(source ? ["--import", "tsx"] : [])],
    windowsHide: true,
    timeout: Math.max(1, job.expires_at.getTime() - Date.now())
  });
  return new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error("后台任务进程意外退出"));
    });
    child.send({ config, id: job.id, attempt: job.attempts });
  });
}

/** 每个 API 实例最多派发一个后台作业。与同步传输共享配额，空闲时不保留子进程。 */
export function registerArchiveQueue(app: FastifyInstance): void {
  const { db, config, logger } = app.ctx;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  let requested = false;

  async function next(): Promise<void> {
    try {
      // 空队列的定时探测不应短暂占满只有一个槽的实例。
      const pending = await pendingArchives(db).limit(1).executeTakeFirst();
      if (!pending) return;
      await app.runFileTransfer(async () => {
        const job = await claimArchive(db);
        if (!job) return;
        requested = true;
        if (job.attempts > 3) {
          await failArchive(db, job, errors.internal("任务多次中断，请重新提交"));
          return;
        }
        await runWorker(config, job);
      });
    } catch (error) {
      // 配额已占满时任务仍处于排队状态。进程退出或数据库中断则等租约到期再认领。
      if (!(error instanceof AppError && error.code === "RATE_LIMITED")) {
        logger.error({ err: error }, "后台任务调度失败，稍后重试");
      }
    }
  }

  function wake(): void {
    if (closed) return;
    if (running) {
      requested = true;
      return;
    }
    requested = false;
    running = runWithContext(app.ctx, next).finally(() => {
      running = undefined;
      if (requested) setImmediate(wake);
    });
  }

  app.decorate("wakeArchiveQueue", () => { setImmediate(wake); });
  app.addHook("onListen", async () => {
    wake();
    timer = setInterval(wake, 10_000);
    timer.unref();
  });
  app.addHook("onClose", async () => {
    closed = true;
    clearInterval(timer);
    await running;
  });
}
