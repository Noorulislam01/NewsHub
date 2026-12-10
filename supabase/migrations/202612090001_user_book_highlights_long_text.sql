-- Long selections (multi-paragraph highlights) were rejected by the 2000-char
-- check even though a full page of extracted text can exceed that. Raise the
-- bound so any realistic page selection saves; the client caps at 20000.
alter table public.user_book_highlights
  drop constraint if exists user_book_highlights_text_check;

alter table public.user_book_highlights
  add constraint user_book_highlights_text_check
  check (char_length(btrim(text)) between 1 and 50000);

notify pgrst, 'reload schema';
