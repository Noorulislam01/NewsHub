-- Private folders for organizing each user's uploaded books.
create table if not exists public.user_book_folders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 60),
  created_at timestamptz not null default now(),
  constraint user_book_folders_owner_id_unique unique (id, user_id)
);

create unique index if not exists user_book_folders_owner_name_unique
  on public.user_book_folders (user_id, lower(btrim(name)));

alter table public.user_books
  add column if not exists folder_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'user_books_folder_owner_fkey'
      and conrelid = 'public.user_books'::regclass
  ) then
    alter table public.user_books
      add constraint user_books_folder_owner_fkey
      foreign key (folder_id, user_id)
      references public.user_book_folders (id, user_id)
      on delete set null (folder_id);
  end if;
end;
$$;

create index if not exists user_books_owner_folder_created_idx
  on public.user_books (user_id, folder_id, created_at desc);

alter table public.user_book_folders enable row level security;
revoke all on table public.user_book_folders from anon, authenticated;
grant select, insert, delete on table public.user_book_folders to authenticated;

drop policy if exists "Users can read their own book folders" on public.user_book_folders;
create policy "Users can read their own book folders"
  on public.user_book_folders for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own book folders" on public.user_book_folders;
create policy "Users can create their own book folders"
  on public.user_book_folders for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can delete their own book folders" on public.user_book_folders;
create policy "Users can delete their own book folders"
  on public.user_book_folders for delete to authenticated
  using ((select auth.uid()) = user_id);

grant update (folder_id) on public.user_books to authenticated;
drop policy if exists "Users can move their own books between folders" on public.user_books;
create policy "Users can move their own books between folders"
  on public.user_books for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
