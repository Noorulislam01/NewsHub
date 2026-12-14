-- Urdu and Hindi page translations a reader has already been given. Gemini is paid for a page
-- at a time, so the finished translation is kept here: the same page opened again — later in
-- the same session, on a later day, or on another device — is shown without asking again.
create table if not exists public.user_book_translations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  book_id uuid not null references public.user_books (id) on delete cascade,
  page integer not null check (page > 0),
  language text not null check (language in ('ur', 'hi')),
  -- The cleaned page text this translation was made from. The same page number can hold a
  -- different extraction after an update, and a row whose source has changed must not be
  -- served again as if it still described the page on screen.
  source_hash text not null check (char_length(source_hash) between 1 and 64),
  text text not null check (char_length(text) > 0),
  created_at timestamptz not null default now(),
  -- One translation per page and language, so a page translated twice is stored once.
  unique (user_id, book_id, page, language)
);

create index if not exists user_book_translations_owner_book_language_idx
  on public.user_book_translations (user_id, book_id, language, page);

alter table public.user_book_translations enable row level security;
revoke all on table public.user_book_translations from anon, authenticated;
grant select, insert, update, delete on table public.user_book_translations to authenticated;

drop policy if exists "Users can read their own book translations" on public.user_book_translations;
create policy "Users can read their own book translations"
  on public.user_book_translations for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own book translations" on public.user_book_translations;
create policy "Users can create their own book translations"
  on public.user_book_translations for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.user_books
      where user_books.id = book_id and user_books.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can update their own book translations" on public.user_book_translations;
create policy "Users can update their own book translations"
  on public.user_book_translations for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own book translations" on public.user_book_translations;
create policy "Users can delete their own book translations"
  on public.user_book_translations for delete to authenticated
  using ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
