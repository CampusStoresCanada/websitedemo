-- Member welcomes — a third kind on the existing ghost pipeline.
--
-- A store that joins CSC, or comes back to it, gets a welcome drafted in
-- Stephen Thomas's name. It waits for his approval like everything else in
-- this table.
--
-- Keyed on the ARRIVAL, not the organisation. new_partner is one announcement
-- per partner ever, because a returning partner is not news. For a member the
-- return IS the news, and a store can leave and come back more than once, so
-- one-per-org would silently swallow the second return. The membership_state_log
-- row that made the store active is the event being announced.

alter table public.ghost_announcements
  add column if not exists membership_log_id uuid
    references public.membership_state_log(id) on delete set null;

alter table public.ghost_announcements
  drop constraint ghost_announcements_kind_check,
  add constraint ghost_announcements_kind_check
    check (kind in ('new_partner', 'board_recap', 'new_member'));

-- Each kind must carry what it is about. membership_log_id is deliberately not
-- required here: the foreign key clears it if a log row is ever removed, and a
-- published welcome must survive that.
alter table public.ghost_announcements
  drop constraint ghost_announcements_org_or_meeting_check,
  add constraint ghost_announcements_org_or_meeting_check
    check (
      (kind = 'new_partner' and organization_id is not null) or
      (kind = 'new_member'  and organization_id is not null) or
      (kind = 'board_recap' and meeting_id is not null)
    );

create unique index if not exists ghost_announcements_new_member_arrival_idx
  on public.ghost_announcements(membership_log_id)
  where kind = 'new_member';

comment on column public.ghost_announcements.membership_log_id is
  'The membership_state_log row that made the store active. Set on new_member rows only: one welcome per arrival, so a store that leaves and returns is welcomed again.';
