-- When staff count a travel bursary request as late.
--
-- Steve, 2026-11-30: "Can we add a tag for people who apply for the bursary
-- after today?" Schools were told November 27 (bursary_request_closes_at) and
-- requests keep being accepted until the designation deadline. This third date
-- is for staff only: a request SUBMITTED at or after it is tagged Late in the
-- bursary queue and the War Room. No school sees it, and it closes nothing.
--
-- Null: nothing is tagged. Same instant convention as the other bursary dates:
-- 2026-12-01T08:00Z is the end of November 30 in every Canadian zone.
alter table public.conference_instances
  add column if not exists bursary_late_from timestamptz;

update public.conference_instances
set bursary_late_from = '2026-12-01 08:00:00+00'
where id = '7e650b08-51d1-4573-a332-7d6b6fbc50bd';
