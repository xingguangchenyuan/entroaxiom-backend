import type { AppConfig } from "../../config.js";
import type { Db, Executor } from "../../db/index.js";
import { errors } from "../../http/errors.js";
import { iso } from "../../http/serialize.js";
import { hashIp, randomToken, sha256Hex } from "../../lib/crypto.js";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../../lib/passwords.js";
import { addHours } from "../../lib/time.js";

/** 接口里允许出现的会员形状：永远没有 password_hash、会话 token 与 IP。 */
export interface MemberView {
  id: string;
  email: string;
  nickname: string;
  avatar: string | null;
  createdAt: string | null;
}

export interface MemberRow {
  id: string;
  email: string;
  password_hash: string;
  nickname: string;
  avatar: string | null;
  created_at: Date | string;
  disabled_at: Date | string | null;
}

export interface MemberSessionContext {
  sessionId: string;
  expiresAt: Date;
  member: MemberView;
}

export interface CreatedMemberSession {
  token: string;
  sessionId: string;
  expiresAt: Date;
}

export interface CreatedMemberLogin {
  member: MemberView;
  token: string;
  expiresAt: Date;
}

/** 空闲刷新节流：和后台会话一样，60 秒内不重复写 last_seen_at。 */
const LAST_SEEN_REFRESH_MS = 60_000;

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

export function memberView(row: {
  id: string;
  email: string;
  nickname: string;
  avatar: string | null;
  created_at: Date | string;
}): MemberView {
  return {
    id: row.id,
    email: row.email,
    nickname: row.nickname,
    avatar: row.avatar,
    createdAt: iso(row.created_at)
  };
}

/** 按邮箱查会员（调用方必须传入已规范化的邮箱，与 lower(email) 唯一索引对齐）。 */
export async function findMemberByEmail(db: Db, email: string): Promise<MemberRow | null> {
  const row = await db
    .selectFrom("members")
    .select(["id", "email", "password_hash", "nickname", "avatar", "created_at", "disabled_at"])
    .where("email", "=", email)
    .executeTakeFirst();
  return row ?? null;
}

/**
 * 只建账号、不建会话：注册与本地 seed 共用，路由层不要直接调它。
 * 邮箱唯一索引兜底并发注册：两个请求同时通过查重时，后写入的那个抛 23505。
 */
export async function createMemberRecord(
  exec: Executor,
  config: AppConfig,
  input: { email: string; password: string; nickname: string; avatar?: string | null }
): Promise<MemberView> {
  const passwordHash = await hashPassword(input.password, config.passwordHashMemoryKib);
  const now = new Date();
  const row = await exec
    .insertInto("members")
    .values({
      email: input.email,
      password_hash: passwordHash,
      nickname: input.nickname,
      avatar: input.avatar ?? null,
      created_at: now,
      updated_at: now,
      last_login_at: null,
      disabled_at: null
    })
    .returning(["id", "email", "nickname", "avatar", "created_at"])
    .executeTakeFirstOrThrow();
  return memberView(row);
}

/** 新建会员会话：库中只存 sha256(token)，明文 token 只交给 Set-Cookie。 */
export async function createMemberSession(
  exec: Executor,
  config: AppConfig,
  input: { memberId: string; ip: string; userAgent: string | null }
): Promise<CreatedMemberSession> {
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = addHours(now, config.memberSessionTtlHours);
  const inserted = await exec
    .insertInto("member_sessions")
    .values({
      token_hash: sha256Hex(token),
      member_id: input.memberId,
      expires_at: expiresAt,
      last_seen_at: now,
      revoked_at: null,
      created_ip_hash: hashIp(input.ip, config.ipHashSecret),
      user_agent: input.userAgent ? input.userAgent.slice(0, 300) : null,
      created_at: now
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { token, sessionId: inserted.id, expiresAt };
}

/**
 * 解析会员会话：校验 token 哈希、过期时间、吊销状态与账号禁用状态。
 * 会话没有后台那种「空闲多少小时失效」，只按 expiresAt 到期（30 天）。
 */
export async function resolveMemberSession(
  db: Db,
  config: AppConfig,
  token: string
): Promise<MemberSessionContext | null> {
  if (!token) return null;
  const row = await db
    .selectFrom("member_sessions")
    .innerJoin("members", "members.id", "member_sessions.member_id")
    .select([
      "member_sessions.id as session_id",
      "member_sessions.expires_at as expires_at",
      "member_sessions.last_seen_at as last_seen_at",
      "member_sessions.revoked_at as revoked_at",
      "members.id as member_id",
      "members.email as email",
      "members.nickname as nickname",
      "members.avatar as avatar",
      "members.created_at as created_at",
      "members.disabled_at as disabled_at"
    ])
    .where("member_sessions.token_hash", "=", sha256Hex(token))
    .executeTakeFirst();

  if (!row) return null;
  const now = Date.now();
  if (row.revoked_at) return null;
  if (row.disabled_at) return null;
  if (new Date(row.expires_at).getTime() <= now) return null;

  if (now - new Date(row.last_seen_at).getTime() > LAST_SEEN_REFRESH_MS) {
    await db
      .updateTable("member_sessions")
      .set({ last_seen_at: new Date() })
      .where("id", "=", row.session_id)
      .execute();
  }

  return {
    sessionId: row.session_id,
    expiresAt: new Date(row.expires_at),
    member: memberView({
      id: row.member_id,
      email: row.email,
      nickname: row.nickname,
      avatar: row.avatar,
      created_at: row.created_at
    })
  };
}

/** 吊销会话；返回是否真的吊销（false 表示已被别的请求抢先吊销或不存在）。 */
export async function revokeMemberSession(exec: Executor, sessionId: string): Promise<boolean> {
  const result = await exec
    .updateTable("member_sessions")
    .set({ revoked_at: new Date() })
    .where("id", "=", sessionId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}

/**
 * 注册：查重、建账号、建会话、写 last_login_at 在同一个事务里。
 * 并发注册同一邮箱时靠 lower(email) 唯一索引兜底，转成 409 EMAIL_TAKEN。
 */
export async function registerMember(
  db: Db,
  config: AppConfig,
  input: {
    email: string;
    password: string;
    nickname: string;
    avatar?: string | null;
    ip: string;
    userAgent: string | null;
  }
): Promise<CreatedMemberLogin> {
  try {
    return await db.transaction().execute(async trx => {
      const existing = await trx
        .selectFrom("members")
        .select("id")
        .where("email", "=", input.email)
        .executeTakeFirst();
      if (existing) throw errors.emailTaken();

      const member = await createMemberRecord(trx, config, input);
      const session = await createMemberSession(trx, config, {
        memberId: member.id,
        ip: input.ip,
        userAgent: input.userAgent
      });
      const now = new Date();
      await trx.updateTable("members").set({ last_login_at: now }).where("id", "=", member.id).execute();
      return { member, token: session.token, expiresAt: session.expiresAt };
    });
  } catch (error) {
    // 并发注册时查重会同时通过，唯一索引冲突是最终的裁决者
    if (isUniqueViolation(error)) throw errors.emailTaken();
    throw error;
  }
}

/**
 * 登录：邮箱不存在时也跑一次等价的 Argon2id 运算，让「邮箱不存在」与
 * 「口令错误」在响应时间上无法区分；两种情况统一抛 INVALID_CREDENTIALS。
 */
export async function authenticateMember(
  db: Db,
  config: AppConfig,
  input: { email: string; password: string; ip: string; userAgent: string | null }
): Promise<CreatedMemberLogin> {
  const row = await findMemberByEmail(db, input.email);
  if (!row) {
    await burnPasswordCheck(input.password, config.passwordHashMemoryKib);
    throw errors.invalidCredentials();
  }
  const matched = await verifyPassword(row.password_hash, input.password, config.passwordHashMemoryKib);
  if (!matched) throw errors.invalidCredentials();
  if (row.disabled_at) throw errors.forbidden("账号已被停用");

  return db.transaction().execute(async trx => {
    const session = await createMemberSession(trx, config, {
      memberId: row.id,
      ip: input.ip,
      userAgent: input.userAgent
    });
    const now = new Date();
    await trx.updateTable("members").set({ last_login_at: now }).where("id", "=", row.id).execute();
    return { member: memberView(row), token: session.token, expiresAt: session.expiresAt };
  });
}

/**
 * 改资料：只用「字段是否出现」决定改不改，avatar 显式传 null 才清空，
 * 省略 avatar 表示保持原值。返回接口形状（不含口令哈希）。
 */
export async function updateMemberProfile(
  db: Db,
  memberId: string,
  input: { nickname?: string; avatar?: string | null }
): Promise<MemberView> {
  return db.transaction().execute(async trx => {
    const updated = await trx
      .updateTable("members")
      .set({
        updated_at: new Date(),
        ...(input.nickname === undefined ? {} : { nickname: input.nickname }),
        ...(input.avatar === undefined ? {} : { avatar: input.avatar })
      })
      .where("id", "=", memberId)
      .returning(["id", "email", "nickname", "avatar", "created_at"])
      .executeTakeFirst();
    if (!updated) throw errors.unauthorized();
    return memberView(updated);
  });
}
