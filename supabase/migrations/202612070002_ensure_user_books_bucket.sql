-- Ensure the private PDF bucket exists and only its owner can access their files.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('user-books', 'user-books', false, 52428800, array['application/pdf'])
on conflict (id) do update
set name = excluded.name,
    public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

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
