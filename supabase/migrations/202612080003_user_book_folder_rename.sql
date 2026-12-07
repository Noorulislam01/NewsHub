-- Allow each authenticated user to rename only their own private book folders.
grant update (name) on public.user_book_folders to authenticated;

drop policy if exists "Users can rename their own book folders" on public.user_book_folders;
create policy "Users can rename their own book folders"
  on public.user_book_folders for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
