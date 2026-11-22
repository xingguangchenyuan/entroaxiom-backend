/**
 * 前台会员的字段规则：邮箱规范化、口令强度、昵称与印记（avatar）。
 * 路由层只负责把这里的判断翻译成 422，规则本身只写一份，
 * 上层的公开契约和单元测试共用同一份实现。
 */

export const MEMBER_EMAIL_MAX_CHARS = 254;
export const MEMBER_PASSWORD_MIN_CHARS = 10;
export const MEMBER_PASSWORD_MAX_CHARS = 72;
export const MEMBER_NICKNAME_MIN_CHARS = 2;
export const MEMBER_NICKNAME_MAX_CHARS = 24;

/** 站点七个印记 key；头像是其中一种或 null（前端按 key 渲染 SVG，不收任意 URL）。 */
export const MEMBER_AVATAR_KEYS = [
  "sun",
  "moon",
  "mercury",
  "venus",
  "mars",
  "jupiter",
  "saturn"
] as const;

export type MemberAvatarKey = (typeof MEMBER_AVATAR_KEYS)[number];

/** 邮箱本地部分允许的 ASCII 字符，不引入广义国际化地址，避免同形字混淆。 */
const EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** 控制字符在 JSON 里可以合法传输，但存进昵称会污染日志与页面，直接剥掉。 */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/gu;

/** 注册、登录统一先规范化：去首尾空白 + 转小写（与 lower(email) 唯一索引一致）。 */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(raw: string): boolean {
  const email = normalizeEmail(raw);
  if (email.length === 0 || email.length > MEMBER_EMAIL_MAX_CHARS) return false;
  if (/\s/u.test(email)) return false;
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  const local = email.slice(0, at);
  // 本地部分 64 字符上限来自 RFC 5321；首尾点与连续点是常见的手误
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    return false;
  }
  return EMAIL_PATTERN.test(email);
}

/** 返回口令不符合要求的原因；空数组表示通过。长度按 Unicode 码点计。 */
export function memberPasswordProblems(password: string): string[] {
  const problems: string[] = [];
  const length = [...password].length;
  if (length < MEMBER_PASSWORD_MIN_CHARS) {
    problems.push(`口令至少需要 ${MEMBER_PASSWORD_MIN_CHARS} 个字符`);
  }
  if (length > MEMBER_PASSWORD_MAX_CHARS) {
    problems.push(`口令不能超过 ${MEMBER_PASSWORD_MAX_CHARS} 个字符`);
  }
  if (!/\p{L}/u.test(password)) problems.push("口令至少要包含一个字母");
  if (!/\p{N}/u.test(password)) problems.push("口令至少要包含一个数字");
  return problems;
}

/** 昵称规范化：剥掉控制字符再 trim；长度校验用规范化后的值。 */
export function normalizeNickname(raw: string): string {
  return raw.replace(CONTROL_CHARS, "").trim();
}

/** 返回昵称不符合要求的原因；null 表示通过。 */
export function nicknameProblem(nickname: string): string | null {
  const length = [...nickname].length;
  if (length < MEMBER_NICKNAME_MIN_CHARS) {
    return `昵称至少需要 ${MEMBER_NICKNAME_MIN_CHARS} 个字符`;
  }
  if (length > MEMBER_NICKNAME_MAX_CHARS) {
    return `昵称不能超过 ${MEMBER_NICKNAME_MAX_CHARS} 个字符`;
  }
  return null;
}

/**
 * 不填昵称时的默认值：邮箱 @ 前缀的前 16 个字符。
 * 前缀只有 1 个字符（极短邮箱）时补成合法昵称，否则用户会在注册时莫名 422。
 */
export function defaultNickname(email: string): string {
  const local = normalizeEmail(email).split("@")[0] ?? "";
  const prefix = [...normalizeNickname(local)].slice(0, 16).join("");
  if ([...prefix].length >= MEMBER_NICKNAME_MIN_CHARS) return prefix;
  return `会员${prefix}`;
}

export function isMemberAvatar(value: unknown): value is MemberAvatarKey {
  return typeof value === "string" && (MEMBER_AVATAR_KEYS as readonly string[]).includes(value);
}
