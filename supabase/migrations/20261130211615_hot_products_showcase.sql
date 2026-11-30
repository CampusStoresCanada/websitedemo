-- Hot Products Showcase: member schools sign up with a product, and the running
-- order, the slides, the vendor tags and the invitation all read from here.
--
-- Steve, 2026-11-30: the board runs it online on January 20, 2027. Schools fill
-- in a sign-up page rather than their store page, because it asks for the vendor,
-- price and margin, which must not be readable by vendors. A school that has not
-- finished by the deadline goes to the end of the order.
--
-- Nothing here is readable by a signed-in browser. Every read and write goes
-- through lib/hot-products with its own access check, so the vendors who also
-- hold logins cannot reach a margin or the join link.

create table public.hot_product_showcases (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- First instant that is too late to hold a place in the order (exclusive, as
  -- every other deadline here is), at midnight Pacific, so the last day is a
  -- whole day for every school. Read it with formatDeadline.
  slots_close_at timestamptz not null,
  -- Whose exhibitors the vendor list offers, and whose booths the tags go to.
  conference_id uuid references public.conference_instances(id) on delete set null,
  -- The event people RSVP to, on the site or in Circle. Set once it exists.
  event_id uuid references public.events(id) on delete set null,
  -- Kept off `events` on purpose: that row is readable by partners.
  join_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint hot_product_showcases_times check (ends_at > starts_at and slots_close_at <= starts_at)
);

create unique index hot_product_showcases_event on public.hot_product_showcases (event_id) where event_id is not null;

create table public.hot_products (
  id uuid primary key default gen_random_uuid(),
  showcase_id uuid not null references public.hot_product_showcases(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  presenter_contact_id uuid references public.contacts(id) on delete set null,
  presenter_name text,
  product_name text,
  photo_path text,
  -- An exhibitor picked from the list, or a name typed in. Never both.
  vendor_organization_id uuid references public.organizations(id) on delete set null,
  vendor_name text,
  price_cents integer check (price_cents is null or price_cents between 1 and 10000000),
  margin_percent numeric(5,2) check (margin_percent is null or margin_percent between -100 and 100),
  why_hot text,
  -- The school's own page admin asked for the photo to go on its store page.
  use_on_store_page boolean not null default false,
  signed_up_by uuid references public.profiles(id) on delete set null,
  signed_up_at timestamptz not null default now(),
  -- When every question was first answered, and still is. This is the order.
  completed_at timestamptz,
  withdrawn_at timestamptz,
  updated_at timestamptz not null default now()
);

create index hot_products_showcase on public.hot_products (showcase_id, organization_id);

-- One invitation per person per showcase. The row is the claim: it is inserted
-- before the email goes, so two runs cannot both send.
create table public.hot_product_invites (
  showcase_id uuid not null references public.hot_product_showcases(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  email text not null,
  claimed_at timestamptz not null default now(),
  sent_at timestamptz,
  error text,
  primary key (showcase_id, user_id)
);

alter table public.hot_product_showcases enable row level security;
alter table public.hot_products enable row level security;
alter table public.hot_product_invites enable row level security;

revoke all on public.hot_product_showcases, public.hot_products, public.hot_product_invites from anon, authenticated;
grant all on public.hot_product_showcases, public.hot_products, public.hot_product_invites to service_role;

insert into public.hot_product_showcases (name, starts_at, ends_at, slots_close_at, conference_id)
select 'Hot Products Showcase',
       '2027-01-20 12:00 America/Toronto'::timestamptz,
       '2027-01-20 13:15 America/Toronto'::timestamptz,
       '2027-01-16 00:00 America/Vancouver'::timestamptz,
       c.id
from public.conference_instances c
where c.year = 2027 and c.edition_code = '99';

insert into public.message_templates (key, category, name, description, subject, body_html, body_blocks, variable_keys, is_system, is_transactional)
values (
  'hot_products_invite',
  'conference',
  'Hot Products Showcase: add your product',
  'Sent once to each member who RSVPs to the Hot Products Showcase, in Circle or on the site.',
  'Add your hot product for {{showcase_day}}',
  $body$<p>Hi {{first_name}},</p>
<p>Thanks for signing up for the {{showcase_name}} on {{showcase_day}} at {{showcase_time}}.</p>
<p>Bringing a product? Tell us about it and we'll make your slide. It takes about five minutes.</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{page_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">Add your hot product</a>
      </td>
    </tr>
  </table>
</div>
<p>You present in the order you finish, so get yours in by {{slots_close_day}}. After that you go to the end.</p>
<p>Just coming to watch? You don't need to fill anything in. The link to join is on the same page.</p>$body$,
  $blocks$[{"id":"hi","type":"text","html":"<p>Hi {{first_name}},</p>"},{"id":"thanks","type":"text","html":"<p>Thanks for signing up for the {{showcase_name}} on {{showcase_day}} at {{showcase_time}}.</p>"},{"id":"ask","type":"text","html":"<p>Bringing a product? Tell us about it and we'll make your slide. It takes about five minutes.</p>"},{"id":"cta","type":"button","text":"Add your hot product","href":"{{page_url}}","align":"left","color":"#EE2A2E"},{"id":"order","type":"text","html":"<p>You present in the order you finish, so get yours in by {{slots_close_day}}. After that you go to the end.</p>"},{"id":"watch","type":"text","html":"<p>Just coming to watch? You don't need to fill anything in. The link to join is on the same page.</p>"}]$blocks$::jsonb,
  array['first_name', 'showcase_name', 'showcase_day', 'showcase_time', 'slots_close_day', 'page_url'],
  true,
  true
)
on conflict (key) do nothing;
