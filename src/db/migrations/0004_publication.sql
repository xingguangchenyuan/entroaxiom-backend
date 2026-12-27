-- Store public shelf values separately from the working copy, track the content
-- revision independently from visibility changes, and bind favorites to rows.

-- A visibility change still increments the public API's optimistic-lock revision.
-- Only edits to these columns count as unpublished content changes.
alter table articles add column if not exists content_revision integer not null default 1;
alter table articles add column if not exists published_content_revision integer;
update articles set content_revision = revision;

-- Inline asset IDs are transformed into URLs on publication. For such bodies,
-- compare with the latest original publish version. Always check the online
-- metadata because old version deduplication omitted metadata-only changes.
update articles as article
set published_content_revision = article.content_revision
from published_article_snapshots as snapshot
where article.status = 'published'
  and snapshot.article_id = article.id
  and snapshot.published_revision = article.published_revision
  and snapshot.public_title = article.title
  and snapshot.public_summary is not distinct from article.summary
  and jsonb_strip_nulls(snapshot.public_meta) = jsonb_strip_nulls(jsonb_build_object(
    'category', article.category, 'tags', article.tags, 'date', article.date,
    'updated', article.updated, 'mood', article.mood, 'place', article.place
  ))
  and (
    snapshot.public_body = article.body or (
      article.body ~ 'asset:[A-Za-z0-9_-]{4,64}' and article.body = (
        select version.body from article_versions as version
        where version.article_id = article.id and version.source = 'publish'
        order by version.version desc limit 1
      )
    )
  );

alter table shelf_items add column if not exists content_revision integer not null default 1;
alter table shelf_items add column if not exists published_content_revision integer;

create function bump_content_revision() returns trigger
language plpgsql as $$
begin
  new.content_revision := old.content_revision + 1;
  return new;
end;
$$;

create trigger articles_content_revision
before update of title, body, summary, category, tags, date, updated, mood, place
on articles for each row
when (row(new.title, new.body, new.summary, new.category, new.tags, new.date,
          new.updated, new.mood, new.place)
      is distinct from
      row(old.title, old.body, old.summary, old.category, old.tags, old.date,
          old.updated, old.mood, old.place))
execute function bump_content_revision();

create trigger shelf_content_revision
before update of kind, title, creator, year, rating, status, date, tags, quote, review, cover, link
on shelf_items for each row
when (row(new.kind, new.title, new.creator, new.year, new.rating, new.status,
          new.date, new.tags, new.quote, new.review, new.cover, new.link)
      is distinct from
      row(old.kind, old.title, old.creator, old.year, old.rating, old.status,
          old.date, old.tags, old.quote, old.review, old.cover, old.link))
execute function bump_content_revision();

create table if not exists published_shelf_snapshots (
  id                 text primary key references shelf_items (id) on delete cascade,
  kind               text not null check (kind in ('book', 'film', 'music')),
  title              text not null,
  creator            text,
  year               integer,
  rating             numeric(2, 1),
  status             text not null check (status in ('done', 'doing', 'want')),
  date               date,
  tags               text[],
  quote              text,
  review             text,
  cover              text,
  link               text,
  published_at       timestamptz not null,
  published_revision integer not null
);

-- Freeze every currently published item. Preserve the exact public cover that
-- viewers already received, including copy-public covers from file references.
insert into published_shelf_snapshots (
  id, kind, title, creator, year, rating, status, date, tags, quote, review,
  cover, link, published_at, published_revision
)
select item.id, item.kind, item.title, item.creator, item.year, item.rating,
       item.status, item.date, item.tags, item.quote, item.review,
       coalesce(item.published_cover,
         case
           when item.cover ~* '^https?://' then item.cover
           when source_file.id is not null then '/uploads/public/' || source_file.id || '.' || source_file.ext
           when item.cover_visibility = 'public' then public_copy.url
         end
       ),
       item.link, coalesce(item.published_at, item.updated_at), coalesce(item.published_revision, item.revision)
from shelf_items as item
left join files as source_file on 'asset:' || source_file.id = item.cover
  and source_file.visibility = 'public'
  and source_file.status = 'ready'
  and source_file.deleted_at is null
left join lateral (
  select '/uploads/public/' || file.id || '.' || file.ext as url
  from file_references as reference
  join files as file on file.id = reference.file_id
  where reference.owner = 'shelf'
    and reference.target_id = item.id
    and reference.usage = 'published'
    and 'asset:' || file.id = item.cover || '-pub'
    and file.visibility = 'public'
    and file.status = 'ready'
    and file.deleted_at is null
  limit 1
) as public_copy on true
where item.publication_status = 'published'
on conflict (id) do nothing;

update shelf_items as item
set published_cover = snapshot.cover,
    published_content_revision = item.content_revision
from published_shelf_snapshots as snapshot
where snapshot.id = item.id;

-- Older shelf saves could replace the online cover without replacing its
-- reference. Rebuild this derived set directly from the frozen URLs.
delete from file_references where owner = 'shelf' and usage = 'published';
insert into file_references (file_id, owner, target_id, usage, target_version, is_public)
select file.id, 'shelf', snapshot.id, 'published', snapshot.published_revision, true
from published_shelf_snapshots as snapshot
join files as file on snapshot.cover = '/uploads/public/' || file.id || '.' || file.ext
where file.visibility = 'public' and file.status = 'ready' and file.deleted_at is null;

create index if not exists published_shelf_snapshots_order_idx
  on published_shelf_snapshots (published_at desc, id);

-- Move only pre-existing orphaned / mismatched favorites into a member-owned
-- legacy table. This keeps a member's history without allowing an ID reused by a
-- different item to inherit that count.
create table if not exists member_favorites_legacy (
  member_id     uuid not null references members (id) on delete cascade,
  resource_type text not null check (resource_type in ('essay', 'note', 'shelf', 'file')),
  resource_id   text not null,
  created_at    timestamptz not null,
  primary key (member_id, resource_type, resource_id)
);

with orphaned as (
  delete from member_favorites as favorite
  where not (
    (favorite.resource_type = 'essay' and exists (
      select 1 from articles where id = favorite.resource_id and resource_type = 'essays'
    )) or
    (favorite.resource_type = 'note' and exists (
      select 1 from articles where id = favorite.resource_id and resource_type = 'notes'
    )) or
    (favorite.resource_type = 'shelf' and exists (
      select 1 from shelf_items where id = favorite.resource_id
    )) or
    (favorite.resource_type = 'file' and exists (
      select 1 from files where id = favorite.resource_id
    ))
  )
  returning member_id, resource_type, resource_id, created_at
)
insert into member_favorites_legacy (member_id, resource_type, resource_id, created_at)
select member_id, resource_type, resource_id, created_at from orphaned;

alter table member_favorites
  add column if not exists article_id text generated always as (
    case when resource_type in ('essay', 'note') then resource_id else null end
  ) stored,
  add column if not exists shelf_id text generated always as (
    case when resource_type = 'shelf' then resource_id else null end
  ) stored,
  add column if not exists file_id text generated always as (
    case when resource_type = 'file' then resource_id else null end
  ) stored;

alter table member_favorites
  add constraint member_favorites_article_fk foreign key (article_id) references articles (id) on delete cascade,
  add constraint member_favorites_shelf_fk foreign key (shelf_id) references shelf_items (id) on delete cascade,
  add constraint member_favorites_file_fk foreign key (file_id) references files (id) on delete cascade;

-- Index the generated columns used by foreign-key cascades.
create index member_favorites_article_idx on member_favorites (article_id) where article_id is not null;
create index member_favorites_shelf_idx on member_favorites (shelf_id) where shelf_id is not null;
create index member_favorites_file_idx on member_favorites (file_id) where file_id is not null;
