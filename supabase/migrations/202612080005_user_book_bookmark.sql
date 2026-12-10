-- A book can hold a single bookmark page so the reader can reopen it on that page.
alter table public.user_books
  add column if not exists bookmark_page integer check (bookmark_page is null or bookmark_page > 0);

grant update (bookmark_page) on public.user_books to authenticated;

drop policy if exists "Users can bookmark their own uploaded books" on public.user_books;
create policy "Users can bookmark their own uploaded books"
  on public.user_books for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
