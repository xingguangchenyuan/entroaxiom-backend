import "@fastify/cookie";
import type { AppContext } from "../context.js";
import type { SessionContext } from "../modules/admin/sessions.js";
import type { RateLimiter } from "../lib/rate-limit.js";

declare module "fastify" {
  interface FastifyInstance {
    ctx: AppContext;
    wakeArchiveQueue(): void;
    runFileTransfer<T>(work: () => Promise<T>): Promise<T>;
    limiters: Record<"login" | "guestbook" | "memberRegister" | "memberLogin", RateLimiter>;
  }
  interface FastifyRequest {
    /** 已通过 sid cookie 解析出的会话；公开路由上为 null。 */
    session: SessionContext | null;
  }
}
