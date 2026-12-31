-- Store each discovered video once with many-to-many industry, topic, and
-- personality facets. These arrays let one episode appear in every matching
-- discovery view without inserting duplicate video rows.
alter table public.podcast_videos
  add column if not exists industry_ids text[] not null default '{}',
  add column if not exists topic_ids text[] not null default '{}',
  add column if not exists people text[] not null default '{}';

-- Existing category ids represented subject matter, so preserve them as topics.
update public.podcast_videos
set topic_ids = category_ids
where cardinality(topic_ids) = 0 and cardinality(category_ids) > 0;

create index if not exists podcast_videos_industry_ids_idx
  on public.podcast_videos using gin (industry_ids);
create index if not exists podcast_videos_topic_ids_idx
  on public.podcast_videos using gin (topic_ids);
create index if not exists podcast_videos_people_idx
  on public.podcast_videos using gin (people);
