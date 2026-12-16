-- A space rule can now keep an event's calendar invitations in step: everyone
-- who qualifies is invited to the event's Google Calendar entry, once.
--
-- Same question the table already answers ("who belongs in this destination,
-- kept in step on a schedule") with a third store, so it is a destination here
-- rather than a second system. Added for the Jan 7 2027 exhibitor session, where
-- the invitation list follows exhibitor seats the way the Exhibitor Events
-- Circle space does.
--
-- ⚠️ STRICTLY ADDITIVE. Prod and local share one database and an hourly job
-- reads this table: one nullable column, and the destination check widened to
-- accept the new value. Every existing row satisfies both old and new checks.

alter table circle_space_rules
  add column if not exists event_id uuid references events(id) on delete cascade;

alter table circle_space_rules
  drop constraint if exists circle_space_rules_destination_target;
alter table circle_space_rules
  add constraint circle_space_rules_destination_target check (
    (destination = 'circle_space' and space_id is not null)
    or (destination = 'google_group' and google_group_email is not null)
    or (destination = 'calendar_event' and event_id is not null)
  );

-- One rule per destination, as for spaces and groups.
create unique index if not exists circle_space_rules_event_id_key
  on circle_space_rules (event_id)
  where event_id is not null;

comment on column circle_space_rules.destination is
  'circle_space | google_group | calendar_event — which store this rule keeps in step.';
comment on column circle_space_rules.event_id is
  'events.id, for a calendar_event rule: qualifying people are invited to its Google Calendar entry.';
