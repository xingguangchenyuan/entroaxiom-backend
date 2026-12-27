import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppConfig } from "../../config.js";
import { PUBLIC_API, type FavoriteType } from "../../contracts/public.generated.js";
import { getContext } from "../../context.js";
import { AppError, errors, type FieldError } from "../../http/errors.js";
import { ok } from "../../http/reply.js";
import { Input, pathId } from "../../http/validation.js";
import {
  MEMBER_AVATAR_KEYS,
  defaultNickname,
  isMemberAvatar,
  isValidEmail,
  memberPasswordProblems,
  nicknameProblem,
  normalizeEmail,
  normalizeNickname
} from "../../lib/member-policy.js";
import {
  authenticateMember,
  registerMember,
  resolveMemberSession,
  revokeMemberSession,
  updateMemberProfile,
  type MemberSessionContext
} from "../../modules/members/service.js";
import {
  FAVORITE_TYPES,
  MAX_FAVORITE_COUNT_IDS,
  addFavorite,
  favoriteCounts,
  isFavoriteType,
  listFavorites,
  removeFavorite
} from "../../modules/favorites/service.js";
import { assertSameOrigin } from "../../plugins/auth.js";

const REGISTER_MAX_PER_HOUR = 5;
const LOGIN_IP_MAX_PER_10_MIN = 20;
const LOGIN_EMAIL_MAX_FAILURES = 10;
const LOGIN_FAILURE_WINDOW_MS = 15 * 60_000;
/** 收藏目标 ID 与 pathId 的上限一致，避免有人拿超长串打满计数接口。 */
const MAX_FAVORITE_ID_CHARS = 120;
const FAVORITE_PATH = PUBLIC_API.memberFavorites + "/:type/:id";
type FavoriteRoute = { Params: { type: string; id: string } };

function userAgentOf(request: FastifyRequest): string | null {
  const raw = request.headers["user-agent"];
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return value ? value.slice(0, 300) : null;
}

function cookieOptions(config: AppConfig, expiresAt: Date) {
  return {
    httpOnly: true,
    secure: config.publicOrigin.startsWith("https://"),
    sameSite: "lax" as const,
    path: "/",
    maxAge: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
  };
}

/**
 * 写接口的两道门：先同源（Origin/Referer），再要求 X-Requested-With: entroaxiom。
 * 与留言接口一致 —— 单靠 SameSite=Lax 不足以覆盖老浏览器与跨站表单。
 */
function assertSameOriginWrite(request: FastifyRequest): void {
  assertSameOrigin(request);
  const marker = request.headers["x-requested-with"];
  if (typeof marker !== "string" || marker !== "entroaxiom") {
    throw errors.forbidden("缺少 X-Requested-With: entroaxiom 请求头");
  }
}

/** 读取并校验当前会员会话；没有有效会话统一 401 UNAUTHORIZED。 */
async function requireMember(request: FastifyRequest): Promise<MemberSessionContext> {
  const config = getContext().config;
  const token = request.cookies[config.memberSessionCookieName];
  const session = token ? await resolveMemberSession(getContext().db, config, token) : null;
  if (!session) throw errors.unauthorized();
  return session;
}

function favoriteTypeParam(raw: string): FavoriteType {
  const value = (raw ?? "").trim();
  if (!isFavoriteType(value)) {
    throw errors.validation([
      { loc: ["path", "type"], msg: `收藏类型必须是 ${FAVORITE_TYPES.join(" / ")} 之一` }
    ]);
  }
  return value;
}

function countIdsFromQuery(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "string") {
    throw errors.validation([{ loc: ["query", "ids"], msg: "ids 必须是逗号分隔的字符串" }]);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (!id) continue;
    if (id.length > MAX_FAVORITE_ID_CHARS) {
      throw errors.validation([{ loc: ["query", "ids"], msg: `单个 ID 不能超过 ${MAX_FAVORITE_ID_CHARS} 个字符` }]);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length > MAX_FAVORITE_COUNT_IDS) {
    throw errors.validation([{ loc: ["query", "ids"], msg: `ids 最多 ${MAX_FAVORITE_COUNT_IDS} 个` }]);
  }
  return ids;
}

/**
 * 前台会员接口：注册 / 登录 / 登出 / 我的资料 + 收藏。
 * 与后台会话完全分离（cookie 名默认 mid），任何响应都不返回口令哈希、token 或 IP。
 */
export async function registerPublicMemberRoutes(app: FastifyInstance): Promise<void> {
  const { memberLogin: memberLoginLimiter, memberRegister: memberRegisterLimiter } = app.limiters;
  app.post("/api/public/auth/register", async (request, reply) => {
    assertSameOriginWrite(request);
    const config = getContext().config;
    const db = getContext().db;
    const ip = request.ip;

    const gate = memberRegisterLimiter.check(`register:${ip}`, REGISTER_MAX_PER_HOUR, 60 * 60_000);
    if (!gate.allowed) {
      throw errors.rateLimited("注册请求太频繁了，请稍后再试", gate.retryAfterSeconds);
    }
    // 限流按「尝试」计数：重复邮箱、弱口令同样消耗配额，避免被用来探测或刷号
    memberRegisterLimiter.record(`register:${ip}`);

    const input = new Input(request.body);
    const emailRaw = input.str("email", { required: true, max: 254, label: "邮箱" });
    const password = input.str("password", { required: true, max: 200, trim: false, label: "密码" });
    const nicknameRaw = input.str("nickname", { max: 24, label: "昵称" });
    // 注册页让用户直接领一个星符（七个 sigil key 之一），这里必须收下：
    // 前端只发一次注册请求，不会再补一次 PATCH，忽略它等于用户选的印记丢失。
    const avatarRaw = input.raw("avatar");
    input.finish();

    const email = normalizeEmail(emailRaw ?? "");
    const problems: FieldError[] = [];
    if (!isValidEmail(email)) problems.push({ loc: ["body", "email"], msg: "邮箱格式不正确" });
    const passwordProblems = memberPasswordProblems(password ?? "");
    if (passwordProblems.length > 0) {
      problems.push({ loc: ["body", "password"], msg: passwordProblems.join("；") });
    }
    const nickname = nicknameRaw === null ? defaultNickname(email) : normalizeNickname(nicknameRaw);
    const nicknameIssue = nicknameProblem(nickname);
    if (nicknameIssue) problems.push({ loc: ["body", "nickname"], msg: nicknameIssue });
    // 不传 avatar 就保持 null（与既有契约兼容）；传了就必须是合法 key
    let avatar: string | null = null;
    if (avatarRaw !== undefined && avatarRaw !== null) {
      if (isMemberAvatar(avatarRaw)) avatar = avatarRaw;
      else problems.push({ loc: ["body", "avatar"], msg: `头像必须是 ${MEMBER_AVATAR_KEYS.join(" / ")} 之一` });
    }
    if (problems.length > 0) throw errors.validation(problems);

    const created = await registerMember(db, config, {
      email,
      password: password ?? "",
      nickname,
      avatar,
      ip,
      userAgent: userAgentOf(request)
    });
    reply.setCookie(config.memberSessionCookieName, created.token, cookieOptions(config, created.expiresAt));
    return ok(reply, { member: created.member }, 201);
  });

  app.post("/api/public/auth/login", async (request, reply) => {
    assertSameOriginWrite(request);
    const config = getContext().config;
    const db = getContext().db;
    const ip = request.ip;

    const ipGate = memberLoginLimiter.check(`login-ip:${ip}`, LOGIN_IP_MAX_PER_10_MIN, 10 * 60_000);
    if (!ipGate.allowed) {
      throw errors.rateLimited("登录尝试太频繁了，请稍后再试", ipGate.retryAfterSeconds);
    }

    const input = new Input(request.body);
    const emailRaw = input.str("email", { required: true, max: 254, label: "邮箱" });
    const password = input.str("password", { required: true, max: 200, trim: false, label: "密码" });
    input.finish();

    const email = normalizeEmail(emailRaw ?? "");
    if (!isValidEmail(email)) {
      throw errors.validation([{ loc: ["body", "email"], msg: "邮箱格式不正确" }]);
    }

    const emailGate = memberLoginLimiter.check(`login-email:${email}`, LOGIN_EMAIL_MAX_FAILURES, LOGIN_FAILURE_WINDOW_MS);
    if (!emailGate.allowed) {
      throw errors.rateLimited("该邮箱登录失败次数过多，请稍后再试", emailGate.retryAfterSeconds);
    }
    memberLoginLimiter.record(`login-ip:${ip}`);

    let created;
    try {
      created = await authenticateMember(db, config, { email, password: password ?? "", ip, userAgent: userAgentOf(request) });
    } catch (error) {
      // 只有口令/账号错误才计入「按邮箱失败」配额；账号被停用不增加猜测次数
      if (error instanceof AppError && error.code === "INVALID_CREDENTIALS") {
        memberLoginLimiter.record(`login-email:${email}`);
      }
      throw error;
    }
    memberLoginLimiter.reset(`login-email:${email}`);
    reply.setCookie(config.memberSessionCookieName, created.token, cookieOptions(config, created.expiresAt));
    return ok(reply, { member: created.member });
  });

  app.post("/api/public/auth/logout", async (request, reply) => {
    assertSameOriginWrite(request);
    const config = getContext().config;
    const token = request.cookies[config.memberSessionCookieName];
    if (token) {
      const session = await resolveMemberSession(getContext().db, config, token);
      if (session) await revokeMemberSession(getContext().db, session.sessionId);
    }
    // 未登录、会话已过期、重复登出都必须是 200：前端退出按钮不该把用户卡在错误页
    reply.clearCookie(config.memberSessionCookieName, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: config.publicOrigin.startsWith("https://")
    });
    return ok(reply, { ok: true });
  });

  app.get("/api/public/auth/me", async (request, reply) => {
    const session = await requireMember(request);
    return ok(reply, { member: session.member });
  });

  app.patch("/api/public/auth/me", async (request, reply) => {
    assertSameOriginWrite(request);
    const db = getContext().db;
    const session = await requireMember(request);

    const input = new Input(request.body);
    const nicknameRaw = input.str("nickname", { max: 24, label: "昵称" });
    const avatarRaw = input.raw("avatar");
    input.finish();

    const problems: FieldError[] = [];
    let nickname: string | undefined;
    if (nicknameRaw !== null) {
      nickname = normalizeNickname(nicknameRaw);
      const issue = nicknameProblem(nickname);
      if (issue) problems.push({ loc: ["body", "nickname"], msg: issue });
    }
    // 字段不出现 = 不改；出现 null = 清空头像；其余必须是七个印记 key 之一
    let avatar: string | null | undefined;
    if (avatarRaw !== undefined) {
      if (avatarRaw === null) avatar = null;
      else if (isMemberAvatar(avatarRaw)) avatar = avatarRaw;
      else problems.push({ loc: ["body", "avatar"], msg: `头像必须是 ${MEMBER_AVATAR_KEYS.join(" / ")} 之一或 null` });
    }
    if (problems.length > 0) throw errors.validation(problems);

    const member = await updateMemberProfile(db, session.member.id, { nickname, avatar });
    return ok(reply, { member });
  });

  app.get(PUBLIC_API.memberFavorites, async (request, reply) => {
    const session = await requireMember(request);
    return ok(reply, { items: await listFavorites(getContext().db, session.member.id) });
  });

  app.put<FavoriteRoute>(
    FAVORITE_PATH,
    async (request, reply) => {
      assertSameOriginWrite(request);
      const session = await requireMember(request);
      const type = favoriteTypeParam(request.params.type);
      const id = pathId(request.params.id, "收藏目标 ID");
      return ok(reply, await addFavorite(getContext().db, session.member.id, type, id));
    }
  );

  app.delete<FavoriteRoute>(
    FAVORITE_PATH,
    async (request, reply) => {
      assertSameOriginWrite(request);
      const session = await requireMember(request);
      const type = favoriteTypeParam(request.params.type);
      const id = pathId(request.params.id, "收藏目标 ID");
      return ok(reply, await removeFavorite(getContext().db, session.member.id, type, id));
    }
  );

  // 计数是纯聚合数字（不返回任何会员身份），前台详情页对访客也要显示「N 人收藏」，
  // 所以这里不要求登录：未登录的访客每打开一个详情页都会请求它，要求会话只会换来一串 401。
  app.get<{ Querystring: { type?: string; ids?: string } }>(
    PUBLIC_API.favoriteCounts,
    async (request, reply) => {
      const typeRaw = typeof request.query.type === "string" ? request.query.type.trim() : "";
      if (!isFavoriteType(typeRaw)) {
        throw errors.validation([
          { loc: ["query", "type"], msg: `type 必须是 ${FAVORITE_TYPES.join(" / ")} 之一` }
        ]);
      }
      const ids = countIdsFromQuery(request.query.ids);
      return ok(reply, { counts: await favoriteCounts(getContext().db, typeRaw, ids) });
    }
  );
}
