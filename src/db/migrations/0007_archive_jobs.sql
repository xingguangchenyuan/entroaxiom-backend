-- 输入与成品仅存在专用暂存区。每次认领递增 attempts，旧执行者不能提交结果。
create table archive_jobs (
  id           text primary key check (id ~ '^[0-9a-f]{32}$'),
  user_id      uuid not null references users (id) on delete cascade,
  ip_hash      text,
  kind         text not null check (kind in ('preview', 'commit', 'export')),
  status       text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  payload      jsonb not null,
  result       jsonb,
  error        jsonb,
  attempts     integer not null default 0 check (attempts >= 0),
  lease_until  timestamptz,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  check ((status = 'running') = (lease_until is not null))
);

create index archive_jobs_pending_idx on archive_jobs (created_at) where status in ('queued', 'running');
create index archive_jobs_expiry_idx on archive_jobs (expires_at);
create index archive_jobs_owner_idx on archive_jobs (user_id, created_at);
