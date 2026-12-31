-- Durable YouTube podcast catalogue and generated analysis cache.
create table if not exists public.podcast_videos (
  video_id text primary key check (length(video_id) = 11),
  title text not null default '',
  description text not null default '',
  channel_name text not null default 'YouTube',
  channel_id text,
  thumbnail_url text,
  published_at timestamptz,
  video_url text not null,
  embed_url text not null,
  duration_seconds integer not null default 0,
  duration_text text not null default '',
  category_id text,
  category_ids text[] not null default '{}',
  view_count bigint not null default 0,
  like_count bigint not null default 0,
  embeddable boolean not null default true,
  processing_status text not null default 'discovered',
  transcript_available boolean,
  discovered_at timestamptz not null default now(),
  last_synced_at timestamptz not null default now()
);
create index if not exists podcast_videos_published_at_idx on public.podcast_videos (published_at desc);
create index if not exists podcast_videos_channel_id_idx on public.podcast_videos (channel_id);
create index if not exists podcast_videos_category_ids_idx on public.podcast_videos using gin (category_ids);

create table if not exists public.podcast_channels (
  channel_id text primary key,
  channel_name text not null default 'YouTube',
  uploads_playlist_id text,
  last_video_published_at timestamptz,
  last_synced_at timestamptz not null default now()
);

create table if not exists public.podcast_sync_state (
  sync_key text primary key,
  last_synced_at timestamptz not null default now(),
  sync_mode text not null default 'discovery'
);

create table if not exists public.podcast_analyses (
  video_id text not null references public.podcast_videos(video_id) on delete cascade,
  mode text not null check (mode in ('analysis', 'summary', 'qa')),
  analysis jsonb not null,
  generated_at timestamptz not null default now(),
  primary key (video_id, mode)
);

alter table public.podcast_videos enable row level security;
alter table public.podcast_channels enable row level security;
alter table public.podcast_sync_state enable row level security;
alter table public.podcast_analyses enable row level security;
-- These tables are accessed only by server routes using SUPABASE_SERVICE_ROLE_KEY.
