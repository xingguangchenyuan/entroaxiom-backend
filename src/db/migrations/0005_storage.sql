-- Persist file cleanup work so a process crash cannot leave a stale file path behind.
create table if not exists storage_cleanup (
  id          bigserial primary key,
  visibility  text not null check (visibility in ('public', 'private')),
  storage_key text not null,
  operation   text not null,
  attempts    integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint storage_cleanup_path_unique unique (visibility, storage_key)
);

create index if not exists storage_cleanup_updated_idx on storage_cleanup (updated_at, id);

-- Import staging directories survive a process crash. The worker retries filesystem cleanup.
alter table imports add column if not exists cleaned_at timestamptz;
create index if not exists imports_expiration_idx on imports (expires_at) where status = 'open';
create index if not exists imports_cleanup_idx on imports (id) where status <> 'open' and cleaned_at is null;
create index if not exists publication_checks_expires_idx on publication_checks (expires_at);
