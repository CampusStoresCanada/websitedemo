-- An officer's report to a members' meeting is a meeting document with its own
-- label, so the members' package can find it (lib/board/meeting-reports.ts).
alter table public.board_documents
  drop constraint board_documents_document_type_check;

alter table public.board_documents
  add constraint board_documents_document_type_check
  check (document_type = any (array[
    'agenda'::text, 'minutes'::text, 'financials'::text,
    'president_report'::text, 'treasurer_report'::text, 'other'::text
  ]));
