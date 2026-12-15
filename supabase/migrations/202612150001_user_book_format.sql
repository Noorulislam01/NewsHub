-- EPUB books share the shelf with PDFs, so a row records which kind it is and the bucket
-- accepts both file types. Existing rows default to 'pdf'.
alter table public.user_books
  add column if not exists format text not null default 'pdf' check (format in ('pdf', 'epub'));

update storage.buckets
  set allowed_mime_types = array['application/pdf', 'application/epub+zip']
  where id = 'user-books';

-- Make the new column visible to PostgREST immediately after the migration runs.
notify pgrst, 'reload schema';
