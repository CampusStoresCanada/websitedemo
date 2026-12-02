-- Attendee reminders: the reminder log gets a PERSON grain beside the org one.
--
-- Same table, two grains, the convention conference_top_choices and
-- org_meeting_refusals already use: a nullable subject column (person_id), null
-- meaning the organisation is the subject. A person row still carries the
-- attendee's organisation when they have one, so the checklist page can show it.
--
-- The old unique (checkpoint_id, organization_id) would allow only ONE attendee
-- per school per checkpoint, so it becomes two partial unique indexes, one per
-- grain. Existing rows are all org rows (person_id null), so the org rule they
-- were held to is unchanged.

alter table public.conference_checklist_reminder_log
  add column if not exists person_id uuid references public.conference_people(id) on delete cascade;

-- An attendee may have no organisation; the person is then the whole subject.
alter table public.conference_checklist_reminder_log
  alter column organization_id drop not null;

alter table public.conference_checklist_reminder_log
  drop constraint if exists conference_checklist_reminder_checkpoint_id_organization_id_key;

create unique index if not exists conference_checklist_reminder_log_org_once
  on public.conference_checklist_reminder_log (checkpoint_id, organization_id)
  where person_id is null;

create unique index if not exists conference_checklist_reminder_log_person_once
  on public.conference_checklist_reminder_log (checkpoint_id, person_id)
  where person_id is not null;

create index if not exists conference_checklist_reminder_log_person_id_idx
  on public.conference_checklist_reminder_log (person_id)
  where person_id is not null;

alter table public.conference_checklist_reminder_log
  drop constraint if exists conference_checklist_reminder_log_has_subject;
alter table public.conference_checklist_reminder_log
  add constraint conference_checklist_reminder_log_has_subject
  check (person_id is not null or organization_id is not null);
