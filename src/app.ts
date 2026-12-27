import { mkdir } from "node:fs/promises";
import fastifyCookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import type { FastifyBaseLogger } from "fastify";
import { loadConfig, type AppConfig } from "./config.js";
import { registerContext, runWithContext } from "./context.js";
import { closeDatabase, createDatabase, createPool, installTypeParsers } from "./db/index.js";
import { createLogger } from "./logger.js";
import { registerArchiveQueue } from "./jobs/queue.js";
import { hasRequiredSchemaVersion } from "./db/migrator.js";
import { recoverAbandonedStaging } from "./modules/assets/staging.js";
import { registerAuth } from "./plugins/auth.js";
import { registerErrorHandler } from "./plugins/errors.js";
import { registerMultipart } from "./plugins/multipart.js";
import { registerSecurity } from "./plugins/security.js";
import { registerStatic } from "./plugins/static.js";
import { registerRoutes } from "./routes/index.js";
import { ensureUploadDirs } from "./modules/assets/storage.js";
import { recoverStorageIntents, retryStorageCleanups } from "./modules/assets/storage-cleanup.js";

export interface BuildOptions {
  config?: AppConfig;
  logger?: FastifyBaseLogger;
}

/**
 * 组装应用：配置 → 日志 → 数据库 → 插件 → 路由。
 * 这里不跑迁移，也不做任何破坏性初始化：迁移永远是独立的运维动作。
 */
export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  installTypeParsers();
  const config = options.config ?? loadConfig();
  const logger = options.logger ?? createLogger(config.logLevel);

  await ensureUploadDirs(config);
  await mkdir(config.importRoot, { recursive: true });
  await mkdir(config.backupRoot, { recursive: true });

  const pool = createPool(config);
  const db = createDatabase(pool);
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: config.maxBodyBytes,
    trustProxy: config.trustProxy
  });

  registerContext(app, { config, db, pool, logger });
  app.decorateRequest("session", null);
  app.addHook("onClose", async () => closeDatabase(db, pool));
  app.addHook("onReady", async () => {
    await runWithContext(app.ctx, async () => {
      try {
        // 标记已清除但在出队前退出时，直接从队列接续。
        if (await hasRequiredSchemaVersion(pool)) {
          await recoverStorageIntents(db);
          await retryStorageCleanups(db, 256);
          await recoverAbandonedStaging(db);
        }
      } catch (error) {
        logger.error({ err: error }, "启动时未完成文件恢复，维护任务将重试");
      }
    });
  });

  await app.register(fastifyCookie);
  registerErrorHandler(app);
  registerSecurity(app);
  await registerMultipart(app, config);
  registerArchiveQueue(app);
  registerAuth(app);
  await registerStatic(app, config);

  app.get("/healthz", async () => ({ status: "ok", uptime: Math.round(process.uptime()) }));

  app.get("/readyz", async (_request, reply) => {
    try {
      if (!(await hasRequiredSchemaVersion(pool))) {
        return reply.code(503).send({ status: "unavailable", reason: "database_migrations_pending" });
      }
      return reply.send({ status: "ready" });
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  await registerRoutes(app);

  return app;
}
