-- Private PDF library owned by each signed-in user.
create table if not exists public.user_books (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 180),
  storage_path text not null unique,
  file_size bigint not null check (file_size > 0 and file_size <= 52428800),
  page_count integer check (page_count is null or page_count > 0),
  created_at timestamptz not null default now(),
  constraint user_books_storage_path_owner check (split_part(storage_path, '/', 1) = user_id::text)
);

create index if not exists user_books_owner_created_idx
  on public.user_books (user_id, created_at desc);

alter table public.user_books enable row level security;
revoke all on table public.user_books from anon, authenticated;
grant select, insert, delete on table public.user_books to authenticated;

drop policy if exists "Users can read their own uploaded books" on public.user_books;
create policy "Users can read their own uploaded books"
  on public.user_books for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can register their own uploaded books" on public.user_books;
create policy "Users can register their own uploaded books"
  on public.user_books for insert to authenticated
  with check ((select auth.uid()) = user_id and split_part(storage_path, '/', 1) = (select auth.uid())::text);

drop policy if exists "Users can delete their own uploaded books" on public.user_books;
create policy "Users can delete their own uploaded books"
  on public.user_books for delete to authenticated
  using ((select auth.uid()) = user_id);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('user-books', 'user-books', false, 52428800, array['application/pdf'])
on conflict (id) do update
set public = false, file_size_limit = 52428800, allowed_mime_types = array['application/pdf'];

drop policy if exists "Users can upload their own PDFs" on storage.objects;
create policy "Users can upload their own PDFs"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'user-books' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "Users can read their own PDFs" on storage.objects;
create policy "Users can read their own PDFs"
  on storage.objects for select to authenticated
  using (bucket_id = 'user-books' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "Users can delete their own PDFs" on storage.objects;
create policy "Users can delete their own PDFs"
  on storage.objects for delete to authenticated
  using (bucket_id = 'user-books' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Make the new table visible to PostgREST immediately after the migration runs.
notify pgrst, 'reload schema';
