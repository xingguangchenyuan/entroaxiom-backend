import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MEMBER_AVATAR_KEYS,
  MEMBER_EMAIL_MAX_CHARS,
  MEMBER_NICKNAME_MAX_CHARS,
  MEMBER_PASSWORD_MAX_CHARS,
  MEMBER_PASSWORD_MIN_CHARS,
  defaultNickname,
  isMemberAvatar,
  isValidEmail,
  memberPasswordProblems,
  nicknameProblem,
  normalizeEmail,
  normalizeNickname
} from "../../src/lib/member-policy.js";

describe("会员邮箱规则", () => {
  it("规范化：去首尾空白并转小写", () => {
    assert.equal(normalizeEmail("  Reader@Example.COM  "), "reader@example.com");
    assert.equal(normalizeEmail("a.b+tag@sub.example.co"), "a.b+tag@sub.example.co");
  });

  it("接受常规邮箱", () => {
    for (const email of [
      "reader@example.com",
      "a.b+tag@sub.example.co",
      "first.last@example.io",
      "user_name-01@example.cn"
    ]) {
      assert.equal(isValidEmail(email), true, email);
    }
  });

  it("接受大写邮箱但按小写校验", () => {
    assert.equal(isValidEmail("Reader@Example.COM"), true);
  });

  it("拒绝缺 @、缺域名点、空白、首尾点与超长邮箱", () => {
    for (const email of ["reader", "reader@example", "reader example@x.com", ".reader@example.com", "reader.@example.com", "reader..x@example.com"]) {
      assert.equal(isValidEmail(email), false, email);
    }
    const tooLong = `${"a".repeat(MEMBER_EMAIL_MAX_CHARS)}@example.com`;
    assert.equal(isValidEmail(tooLong), false);
  });
});

describe("会员口令规则", () => {
  it("接受 10–72 位且同时含字母与数字的口令", () => {
    assert.deepEqual(memberPasswordProblems("Reader2026"), []);
    assert.deepEqual(memberPasswordProblems("a1".repeat(36)), []);
  });

  it("拒绝太短或太长", () => {
    assert.match(memberPasswordProblems("abc123")[0]!, new RegExp(`至少需要 ${MEMBER_PASSWORD_MIN_CHARS}`));
    assert.match(
      memberPasswordProblems(`${"a1".repeat(40)}`)[0]!,
      new RegExp(`不能超过 ${MEMBER_PASSWORD_MAX_CHARS}`)
    );
  });

  it("拒绝纯字母与纯数字", () => {
    assert.ok(memberPasswordProblems("abcdefghij").some(item => item.includes("数字")));
    assert.ok(memberPasswordProblems("1234567890").some(item => item.includes("字母")));
  });
});

describe("会员昵称规则", () => {
  it("规范化：去控制字符并 trim", () => {
    assert.equal(normalizeNickname("  阿星  "), "阿星");
    assert.equal(normalizeNickname("阿\u0000星\u0007"), "阿星");
  });

  it("2–24 个字符（按码点计）", () => {
    assert.equal(nicknameProblem("阿星"), null);
    assert.equal(nicknameProblem("星".repeat(MEMBER_NICKNAME_MAX_CHARS)), null);
    assert.match(nicknameProblem("星")!, /至少需要 2/);
    assert.match(nicknameProblem("星".repeat(MEMBER_NICKNAME_MAX_CHARS + 1))!, /不能超过 24/);
  });

  it("不填昵称时取邮箱前缀前 16 个字符", () => {
    assert.equal(defaultNickname("reader@example.com"), "reader");
    assert.equal(defaultNickname("  Reader@Example.COM "), "reader");
    assert.equal(defaultNickname("a.very.long.local.part@example.com"), "a.very.long.loca");
    // 单字符前缀补成合法昵称，避免极短邮箱注册被 422 卡住
    assert.equal(nicknameProblem(defaultNickname("a@example.com")), null);
  });
});

describe("会员印记（avatar）规则", () => {
  it("只接受站点七个 sigil key", () => {
    for (const key of MEMBER_AVATAR_KEYS) assert.equal(isMemberAvatar(key), true, key);
    assert.equal(MEMBER_AVATAR_KEYS.length, 7);
  });

  it("拒绝其它字符串、null 与任意 URL", () => {
    for (const value of ["pluto", "", "SUN", "https://example.com/a.svg", null, 42]) {
      assert.equal(isMemberAvatar(value), false, String(value));
    }
  });
});
