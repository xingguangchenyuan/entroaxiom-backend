import { AsyncLocalStorage } from "node:async_hooks";
import type { Kysely } from "kysely";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import type { AppConfig } from "./config.js";
import type { Database } from "./db/types.js";
import { RateLimiter } from "./lib/rate-limit.js";
import type { FastifyInstance } from "fastify";

export interface AppContext {
  config: AppConfig;
  db: Kysely<Database>;
  pool: Pool;
  logger: FastifyBaseLogger;
}

const requestContext = new AsyncLocalStorage<AppContext>();

export function getContext(): AppContext {
  const context = requestContext.getStore();
  if (context) return context;
  throw new Error("应用上下文尚未初始化");
}

export function runWithContext<T>(context: AppContext, callback: () => T): T {
  return requestContext.run(context, callback);
}

export function registerContext(app: FastifyInstance, context: AppContext): void {
  app.decorate("ctx", context);
  app.decorate("limiters", {
    login: new RateLimiter(),
    guestbook: new RateLimiter(),
    memberRegister: new RateLimiter(),
    memberLogin: new RateLimiter()
  });
  // 在解析请求体后绑定，保证服务层的异步任务沿用当前 Fastify 实例。
  app.addHook("preHandler", (_request, _reply, done) => {
    runWithContext(context, done);
  });
}
