-- Text highlights a reader paints over a page of their own uploaded books.
create table if not exists public.user_book_highlights (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  book_id uuid not null references public.user_books (id) on delete cascade,
  page integer not null check (page > 0),
  color text not null check (color in ('blue', 'green', 'yellow', 'pink')),
  text text not null check (char_length(btrim(text)) between 1 and 2000),
  -- Which occurrence of the highlighted phrase on the page this mark refers to, so a
  -- word that appears several times stays anchored to the one the reader picked.
  occurrence integer not null default 0 check (occurrence >= 0),
  created_at timestamptz not null default now()
);

create index if not exists user_book_highlights_owner_book_page_idx
  on public.user_book_highlights (user_id, book_id, page);

alter table public.user_book_highlights enable row level security;
revoke all on table public.user_book_highlights from anon, authenticated;
grant select, insert, delete on table public.user_book_highlights to authenticated;
-- Only the color is editable after a highlight is made; the anchored text never changes.
grant update (color) on public.user_book_highlights to authenticated;

drop policy if exists "Users can read their own book highlights" on public.user_book_highlights;
create policy "Users can read their own book highlights"
  on public.user_book_highlights for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own book highlights" on public.user_book_highlights;
create policy "Users can create their own book highlights"
  on public.user_book_highlights for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.user_books
      where user_books.id = book_id and user_books.user_id = (select auth.uid())
    )
  );

drop policy if exists "Users can update their own book highlights" on public.user_book_highlights;
create policy "Users can update their own book highlights"
  on public.user_book_highlights for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own book highlights" on public.user_book_highlights;
create policy "Users can delete their own book highlights"
  on public.user_book_highlights for delete to authenticated
  using ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
