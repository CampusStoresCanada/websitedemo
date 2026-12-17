-- Moderator shifts: who moderates a conference day, and when.
--
-- Steve, 2026-12-17: the board signs up for moderator shifts at Big Ideas Day
-- from a post in Board Stuff. The shifts themselves are NOT stored: they are
-- the stretches between meals on the day's schedule (lib/conference/
-- big-ideas-day.ts), so moving lunch moves them. A row here is one person
-- holding one place on one shift, keyed by when the shift starts.
--
-- ⛔ Additive only: a new table, read and written by the service role.
--
-- Two places per shift (MODERATOR_SHIFT_CAPACITY in the code). `slot` is
-- which place: the unique key on (conference, start, slot) is what stops a
-- third person taking a full shift when two click at once, and the one on
-- (conference, start, person) stops anyone holding both places.

create table if not exists public.conference_moderator_signups (
  id uuid primary key default gen_random_uuid(),
  conference_id uuid not null references public.conference_instances(id) on delete cascade,
  starts_at timestamptz not null,
  slot smallint not null check (slot >= 1),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint conference_moderator_signups_place_key unique (conference_id, starts_at, slot),
  constraint conference_moderator_signups_person_key unique (conference_id, starts_at, profile_id)
);

alter table public.conference_moderator_signups enable row level security;
revoke all on public.conference_moderator_signups from anon, authenticated;
grant all on public.conference_moderator_signups to service_role;

comment on table public.conference_moderator_signups is
  'One person on one moderator shift. Shifts are derived from the day''s schedule; '
  'starts_at says which one.';
