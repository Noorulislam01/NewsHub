-- Allow a book to belong to multiple private folders.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'user_books_owner_id_unique'
      and conrelid = 'public.user_books'::regclass
  ) then
    alter table public.user_books
      add constraint user_books_owner_id_unique unique (id, user_id);
  end if;
end;
$$;

create table if not exists public.user_book_folder_memberships (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  folder_id uuid not null,
  book_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (folder_id, book_id),
  constraint user_book_folder_memberships_folder_owner_fkey
    foreign key (folder_id, user_id)
    references public.user_book_folders (id, user_id)
    on delete cascade,
  constraint user_book_folder_memberships_book_owner_fkey
    foreign key (book_id, user_id)
    references public.user_books (id, user_id)
    on delete cascade
);

create index if not exists user_book_folder_memberships_owner_book_idx
  on public.user_book_folder_memberships (user_id, book_id);

alter table public.user_book_folder_memberships enable row level security;
revoke all on table public.user_book_folder_memberships from anon, authenticated;
grant select, insert, delete on table public.user_book_folder_memberships to authenticated;

drop policy if exists "Users can read their own book folder memberships" on public.user_book_folder_memberships;
create policy "Users can read their own book folder memberships"
  on public.user_book_folder_memberships for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can assign their own books to folders" on public.user_book_folder_memberships;
create policy "Users can assign their own books to folders"
  on public.user_book_folder_memberships for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can remove their own books from folders" on public.user_book_folder_memberships;
create policy "Users can remove their own books from folders"
  on public.user_book_folder_memberships for delete to authenticated
  using ((select auth.uid()) = user_id);

insert into public.user_book_folder_memberships (user_id, folder_id, book_id)
select user_id, folder_id, id
from public.user_books
where folder_id is not null
on conflict (folder_id, book_id) do nothing;

drop policy if exists "Users can move their own books between folders" on public.user_books;
revoke update (folder_id) on public.user_books from authenticated;
alter table public.user_books drop constraint if exists user_books_folder_owner_fkey;
drop index if exists public.user_books_owner_folder_created_idx;
alter table public.user_books drop column if exists folder_id;

notify pgrst, 'reload schema';
