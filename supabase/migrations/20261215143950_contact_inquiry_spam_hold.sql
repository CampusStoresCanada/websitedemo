-- Website contact form: hold obvious spam instead of emailing it to info@.
--
-- Since 2026-12-02 every form message emails the support address. About half of
-- what the form receives is spam (bot strings, SEO and web-design pitches,
-- software and hotel-booking outreach, phishing links), so info@ got all of it.
-- A held message is still saved; it is marked 'spam' and listed separately on
-- /admin/contact with the screen's reason, so a wrong call can be found.

alter table public.contact_inquiries drop constraint contact_inquiries_status_check;
alter table public.contact_inquiries add constraint contact_inquiries_status_check
  check (status = any (array['new'::text, 'in_progress'::text, 'resolved'::text, 'spam'::text]));

alter table public.contact_inquiries add column spam_reason text;

comment on column public.contact_inquiries.spam_reason is
  'Why the spam screen held this message instead of emailing it. The screen''s call, not the sender''s words. Null when the message was forwarded.';
