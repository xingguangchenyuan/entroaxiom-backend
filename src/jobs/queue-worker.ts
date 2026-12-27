import type { AppConfig } from "../config.js";
import { runWithContext } from "../context.js";
import { closeDatabase, createDatabase, createPool } from "../db/index.js";
import { createLogger } from "../logger.js";
import { processArchive } from "./process-archive.js";

interface Work {
  config: AppConfig;
  id: string;
  attempt: number;
}

// 不在命令行传递配置、正文或文件。父进程退出时停工，未提交的任务由下一实例接续。
const disconnected = () => process.exit(1);
process.once("disconnect", disconnected);
process.once("message", async ({ config, id, attempt }: Work) => {
  const logger = createLogger(config.logLevel);
  // 提交事务等待文章行锁时，续租仍须能取得独立连接。
  const pool = createPool({ ...config, pgPoolMax: 2 });
  const db = createDatabase(pool);
  try {
    const job = await db.selectFrom("archive_jobs").selectAll()
      .where("id", "=", id).where("attempts", "=", attempt)
      .where("status", "=", "running").where("expires_at", ">", new Date()).executeTakeFirst();
    if (job) await runWithContext({ config, db, pool, logger }, () => processArchive(job, () => process.exit(0)));
  } catch (error) {
    logger.error({ err: error, jobId: id }, "后台任务进程出错");
    process.exitCode = 1;
  } finally {
    await closeDatabase(db, pool);
    process.off("disconnect", disconnected);
  }
});
