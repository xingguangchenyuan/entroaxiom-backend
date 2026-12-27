-- A transactional version shared by all API processes. A rolled-back change
-- cannot invalidate the public view, and an edit to a working copy is silent.
create table public_content_version (
  singleton boolean primary key default true check (singleton),
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);
insert into public_content_version default values;

create index published_article_snapshots_order_idx
  on published_article_snapshots (published_at desc, article_id);
create index files_public_order_idx on files (updated_at desc, id)
  where visibility = 'public' and status = 'ready' and deleted_at is null;

create function bump_public_content_version() returns trigger
language plpgsql as $$
begin
  case tg_table_name
    when 'articles' then
      if tg_op = 'DELETE' then
        if old.visibility <> 'public' or old.status <> 'published' then return null; end if;
      elsif (old.visibility = 'public' and old.status = 'published') =
            (new.visibility = 'public' and new.status = 'published')
        and old.resource_type = new.resource_type then return null;
      end if;
    when 'shelf_items' then
      if tg_op = 'DELETE' then
        if old.visibility <> 'public' or old.publication_status <> 'published' then return null; end if;
      elsif (old.visibility = 'public' and old.publication_status = 'published') =
            (new.visibility = 'public' and new.publication_status = 'published') then return null;
      end if;
    when 'published_article_snapshots' then
      if not exists (
        select 1 from articles where id = coalesce(new.article_id, old.article_id)
          and status = 'published' and visibility = 'public'
      ) then return null; end if;
    when 'published_shelf_snapshots' then
      if not exists (
        select 1 from shelf_items where id = coalesce(new.id, old.id)
          and publication_status = 'published' and visibility = 'public'
      ) then return null; end if;
    when 'files' then
      if not coalesce(old.visibility = 'public' and old.status = 'ready' and old.deleted_at is null, false)
        and not coalesce(new.visibility = 'public' and new.status = 'ready' and new.deleted_at is null, false)
        then return null;
      end if;
    when 'guestbook' then
      if not coalesce(old.status = 'approved', false) and not coalesce(new.status = 'approved', false)
        then return null;
      end if;
    when 'guestbook_replies' then
      if not exists (
        select 1 from guestbook where id = coalesce(new.guestbook_id, old.guestbook_id) and status = 'approved'
      ) then return null; end if;
  end case;
  update public_content_version set version = version + 1, updated_at = clock_timestamp() where singleton;
  return null;
end;
$$;

-- Initial publication is covered by the snapshot insert, or by the later
-- visibility change if the snapshot was written before the parent went live.
create trigger articles_public_version after update of visibility, status, resource_type or delete on articles
  for each row execute function bump_public_content_version();
create trigger shelf_public_version after update of visibility, publication_status or delete on shelf_items
  for each row execute function bump_public_content_version();
create trigger published_articles_version after insert or update or delete on published_article_snapshots
  for each row execute function bump_public_content_version();
create trigger published_shelf_version after insert or update or delete on published_shelf_snapshots
  for each row execute function bump_public_content_version();
create trigger files_public_version after insert or update or delete on files
  for each row execute function bump_public_content_version();
create trigger guestbook_public_version after insert or update of name, site, body, sigil, status or delete on guestbook
  for each row execute function bump_public_content_version();
create trigger replies_public_version after insert or update or delete on guestbook_replies
  for each row execute function bump_public_content_version();
