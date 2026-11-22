-- 0003_members.sql
-- 前台访客会员：账号、会话、收藏。
-- 约定：邮箱按小写唯一（唯一索引建在 lower(email) 上，不信任写入方的大小写）；
-- 会话只存 token 的 sha256，明文 token 只存在于客户端的 HttpOnly cookie；
-- 收藏是纯计数用途，不含任何会员资料，也不做软删除。

create table if not exists members (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  password_hash text not null,
  nickname      text not null,
  avatar        text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_login_at timestamptz,
  disabled_at   timestamptz,
  constraint members_avatar_check
    check (avatar is null or avatar in ('sun', 'moon', 'mercury', 'venus', 'mars', 'jupiter', 'saturn'))
);

-- 邮箱大小写不敏感：A@Example.com 与 a@example.com 是同一个账号，
-- 唯一索引必须建在 lower(email) 上，否则并发注册能同时写进两条。
create unique index if not exists members_email_lower_unique on members (lower(email));

create table if not exists member_sessions (
  id              uuid primary key default gen_random_uuid(),
  token_hash      text not null,
  member_id       uuid not null references members (id) on delete cascade,
  expires_at      timestamptz not null,
  last_seen_at    timestamptz not null default now(),
  revoked_at      timestamptz,
  created_ip_hash text,
  user_agent      text,
  created_at      timestamptz not null default now(),
  constraint member_sessions_token_hash_unique unique (token_hash)
);

create index if not exists member_sessions_member_idx on member_sessions (member_id);
create index if not exists member_sessions_expires_idx on member_sessions (expires_at);

create table if not exists member_favorites (
  member_id     uuid not null references members (id) on delete cascade,
  resource_type text not null check (resource_type in ('essay', 'note', 'shelf', 'file')),
  resource_id   text not null,
  created_at    timestamptz not null default now(),
  primary key (member_id, resource_type, resource_id)
);

-- 计数用：按 (resource_type, resource_id) 聚合，不扫全表
create index if not exists member_favorites_resource_idx
  on member_favorites (resource_type, resource_id);
