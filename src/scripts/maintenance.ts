import { loadConfig } from "../config.js";
import { closeDatabase, createDatabase, createPool, installTypeParsers } from "../db/index.js";
import { runWithContext } from "../context.js";
import { pruneArticleVersions } from "../modules/content/articles.js";
import { createLogger } from "../logger.js";
import { recoverAbandonedStaging } from "../modules/assets/staging.js";
import { cleanupArchiveJobs } from "../modules/imports/queue.js";
import { cleanupExpiredImports } from "../modules/imports/import.js";
import { recoverStorageIntents, retryStorageCleanups } from "../modules/assets/storage-cleanup.js";

async function main(): Promise<void> {
  const config = loadConfig();
  installTypeParsers();
  const pool = createPool(config);
  const db = createDatabase(pool);
  const logger = createLogger(config.logLevel);
  const context = { config, db, pool, logger };
  try {
    await runWithContext(context, async () => {
      const recoveredIntents = await recoverStorageIntents(db);
      const removedStorageFiles = await retryStorageCleanups(db, 256);
      const cleanedImports = await cleanupExpiredImports(db);
      const expiredArchiveJobs = await cleanupArchiveJobs(db);
      const now = new Date();
      const checks = await db.deleteFrom("publication_checks").where("expires_at", "<=", now).executeTakeFirst();
      const sessions = await db.deleteFrom("sessions").where("expires_at", "<=", now).executeTakeFirst();
      const memberSessions = await db.deleteFrom("member_sessions").where("expires_at", "<=", now).executeTakeFirst();
      const removedVersions = await pruneArticleVersions(db, config.versionRetention);
      const removedStagingEntries = await recoverAbandonedStaging(db);
      logger.info({
        cleanedImports,
        expiredArchiveJobs,
        recoveredIntents,
        removedStagingEntries,
        removedStorageFiles,
        expiredChecks: Number(checks.numDeletedRows),
        expiredSessions: Number(sessions.numDeletedRows),
        expiredMemberSessions: Number(memberSessions.numDeletedRows),
        removedVersions
      }, "维护任务完成");
    });
  } finally {
    await closeDatabase(db, pool);
  }
}

main().catch(error => {
  process.stderr.write(`维护任务失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
