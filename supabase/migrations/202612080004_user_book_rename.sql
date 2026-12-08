-- Allow each authenticated user to rename only their own private books.
grant update (title) on public.user_books to authenticated;

drop policy if exists "Users can rename their own uploaded books" on public.user_books;
create policy "Users can rename their own uploaded books"
  on public.user_books for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
