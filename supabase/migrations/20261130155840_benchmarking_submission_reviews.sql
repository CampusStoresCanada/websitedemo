-- Human review of a whole submission, one store at a time.
--
-- Steve, 2026-11-30: "have humans review for reasonable-ness with the flags
-- that the members have put into their entries all at one time... if someone
-- gets University of Sunshine assigned to them. They click, look through
-- University of Sunshine, then it gives them space to make a note and either
-- choose for additional review / approve and we move on."
--
-- ⛔ Deliberately NOT a third state on benchmarking.verified_by. Steve chose a
-- separate record so the existing stamp keeps meaning exactly what it means
-- today — the committee has signed this year off — and a reviewer saying "I
-- read it and it is reasonable" is a different, earlier act by a different
-- person. Widening verified_by would have been a migration on the submission
-- table itself, under live stores, on the last day of collection.
--
-- The shape is borrowed, not invented. renewal_assignments already says who is
-- chasing which organisation this year (organization_id, assigned_to,
-- assigned_by, assigned_at); benchmarking_field_reviews already says who
-- reviewed a thing and what they resolved (reviewer_id, comment, resolution,
-- resolved_by, resolved_at). This is those two for one subject: the
-- submission. One row per submission, so "who has it" and "what they decided"
-- cannot disagree.
--
-- outcome NULL means nobody has decided yet, which is what separates "not
-- looked at" from "looked at and fine". That third state was the gap: today
-- an unverified submission and a reviewed-and-queried one are indistinguishable.

create table public.benchmarking_submission_reviews (
  id uuid primary key default gen_random_uuid(),

  -- The submission, not the organisation + year: benchmarking already carries
  -- UNIQUE (organization_id, fiscal_year), so this inherits one-per-store-per-
  -- cycle without restating the rule. Cascades, because a review of a deleted
  -- submission is about nothing.
  benchmarking_id uuid not null
    references public.benchmarking(id) on delete cascade,

  -- Who is reading it. Null is a real state: a submission can be reviewed by
  -- whoever picks it up without ever having been handed out.
  assigned_to uuid references public.profiles(id) on delete set null,
  assigned_by uuid references public.profiles(id) on delete set null,
  assigned_at timestamptz,

  -- The reviewer's own words about the whole submission. Field-level notes
  -- live in benchmarking_notes and flag-level ones in delta_flags.committee_
  -- notes; neither has anywhere to say "I read all of this and here is my take".
  note text,

  -- ⛔ Null until somebody decides. Do not default this.
  outcome text check (outcome in ('approved', 'second_look')),
  decided_by uuid references public.profiles(id) on delete set null,
  decided_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (benchmarking_id)
);

-- "What is on my desk", the one query a reviewer makes.
create index benchmarking_submission_reviews_assignee_idx
  on public.benchmarking_submission_reviews (assigned_to)
  where assigned_to is not null;

-- "What is still undecided", the one the lead makes.
create index benchmarking_submission_reviews_undecided_idx
  on public.benchmarking_submission_reviews (benchmarking_id)
  where outcome is null;

-- No grants to anon/authenticated and no policies, the same as every other
-- benchmarking table: `authenticated` holds SELECT on benchmarking and nothing
-- else, so a session-client write here would match zero rows and report
-- success. Everything goes through createAdminClient(), with the authorisation
-- done in the server action.
alter table public.benchmarking_submission_reviews enable row level security;
