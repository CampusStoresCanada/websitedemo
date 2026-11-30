-- Hot Products Showcase: the calendar file and reminders.
--
-- Steve, 2026-11-30: "make sure that we have reminders for the session that tell
-- people to put their product into the thing and send them an .ics file for the
-- meeting." Circle can't attach a file, and vendors can RSVP there, so the site
-- sends these to members only (lib/hot-products/mail.ts), off the hourly Circle
-- RSVP sync.
--
-- circle_event_id is the Circle event people RSVP to. The site's own copy of that
-- event arrives with the sync, so the number is all that has to be known ahead.

alter table public.hot_product_showcases add column circle_event_id bigint unique;

-- One of each email per person per showcase. The row is the claim: it is inserted
-- before the email goes, so two runs cannot both send.
create table public.hot_product_mail (
  showcase_id uuid not null references public.hot_product_showcases(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('calendar', 'add', 'last_call', 'tomorrow')),
  email text not null,
  claimed_at timestamptz not null default now(),
  sent_at timestamptz,
  error text,
  primary key (showcase_id, user_id, kind)
);

alter table public.hot_product_mail enable row level security;
revoke all on public.hot_product_mail from anon, authenticated;
grant all on public.hot_product_mail to service_role;

update public.hot_product_showcases
set circle_event_id = 38914273
where starts_at = '2027-01-20 12:00 America/Toronto'::timestamptz;

insert into public.message_templates (key, category, name, description, subject, body_html, body_blocks, variable_keys, is_system, is_transactional)
values
('hot_products_calendar', 'conference', 'Hot Products: calendar file', 'Sent within the hour to each member who RSVPs. Carries the calendar file.', 'You''re in: {{showcase_name}}, {{showcase_day}}',
$body$<p>Hi {{first_name}},</p>
<p>You're in for the {{showcase_name}} on {{showcase_day}} at {{showcase_time}}. The calendar file is attached, with the link to join.</p>
<p>{{product_line}}</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{page_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">{{button_label}}</a>
      </td>
    </tr>
  </table>
</div>
<p>Just coming to watch? You're all set.</p>$body$,
$blocks$[{"id": "b0", "type": "text", "html": "<p>Hi {{first_name}},</p>"}, {"id": "b1", "type": "text", "html": "<p>You're in for the {{showcase_name}} on {{showcase_day}} at {{showcase_time}}. The calendar file is attached, with the link to join.</p>"}, {"id": "b2", "type": "text", "html": "<p>{{product_line}}</p>"}, {"id": "b3", "type": "button", "text": "{{button_label}}", "href": "{{page_url}}", "align": "left", "color": "#EE2A2E"}, {"id": "b4", "type": "text", "html": "<p>Just coming to watch? You're all set.</p>"}]$blocks$::jsonb,
array['first_name', 'showcase_name', 'showcase_day', 'showcase_time', 'slots_close_day', 'product_line', 'button_label', 'page_url', 'join_url'], true, true),
('hot_products_add', 'conference', 'Hot Products: add your product', 'Sent ten days before places close, to members who RSVP''d and whose store has no finished product.', 'Add your hot product by {{slots_close_day}}',
$body$<p>Hi {{first_name}},</p>
<p>The {{showcase_name}} is {{showcase_day}} at {{showcase_time}}. {{product_line}}</p>
<p>Pick one thing that's selling, add a photo and the numbers, and we'll make your slide. It takes about five minutes.</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{page_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">{{button_label}}</a>
      </td>
    </tr>
  </table>
</div>
<p>You present in the order you finish, so finish by {{slots_close_day}}. After that you go to the end.</p>
<p>Just coming to watch? You're all set. The calendar file is attached.</p>$body$,
$blocks$[{"id": "b0", "type": "text", "html": "<p>Hi {{first_name}},</p>"}, {"id": "b1", "type": "text", "html": "<p>The {{showcase_name}} is {{showcase_day}} at {{showcase_time}}. {{product_line}}</p>"}, {"id": "b2", "type": "text", "html": "<p>Pick one thing that's selling, add a photo and the numbers, and we'll make your slide. It takes about five minutes.</p>"}, {"id": "b3", "type": "button", "text": "{{button_label}}", "href": "{{page_url}}", "align": "left", "color": "#EE2A2E"}, {"id": "b4", "type": "text", "html": "<p>You present in the order you finish, so finish by {{slots_close_day}}. After that you go to the end.</p>"}, {"id": "b5", "type": "text", "html": "<p>Just coming to watch? You're all set. The calendar file is attached.</p>"}]$blocks$::jsonb,
array['first_name', 'showcase_name', 'showcase_day', 'showcase_time', 'slots_close_day', 'product_line', 'button_label', 'page_url', 'join_url'], true, true),
('hot_products_last_call', 'conference', 'Hot Products: last call', 'Sent two days before places close, to members who RSVP''d and whose store has no finished product.', 'Last call for your hot product',
$body$<p>Hi {{first_name}},</p>
<p>{{product_line}} Finish by {{slots_close_day}} to hold your place in the {{showcase_name}}. After that you go to the end.</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{page_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">{{button_label}}</a>
      </td>
    </tr>
  </table>
</div>
<p>Just coming to watch? You're all set. The calendar file is attached.</p>$body$,
$blocks$[{"id": "b0", "type": "text", "html": "<p>Hi {{first_name}},</p>"}, {"id": "b1", "type": "text", "html": "<p>{{product_line}} Finish by {{slots_close_day}} to hold your place in the {{showcase_name}}. After that you go to the end.</p>"}, {"id": "b2", "type": "button", "text": "{{button_label}}", "href": "{{page_url}}", "align": "left", "color": "#EE2A2E"}, {"id": "b3", "type": "text", "html": "<p>Just coming to watch? You're all set. The calendar file is attached.</p>"}]$blocks$::jsonb,
array['first_name', 'showcase_name', 'showcase_day', 'showcase_time', 'slots_close_day', 'product_line', 'button_label', 'page_url', 'join_url'], true, true),
('hot_products_tomorrow', 'conference', 'Hot Products: tomorrow', 'Sent the day before to every member who RSVP''d.', 'Tomorrow at {{showcase_time}}: {{showcase_name}}',
$body$<p>Hi {{first_name}},</p>
<p>The {{showcase_name}} is tomorrow, {{showcase_day}}, at {{showcase_time}}.</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#163D6D;">
        <a href="{{join_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">Join the showcase</a>
      </td>
    </tr>
  </table>
</div>
<p>{{product_line}}</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{page_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">{{button_label}}</a>
      </td>
    </tr>
  </table>
</div>
<p>The calendar file is attached. Please don't forward the link, this one is for members only.</p>$body$,
$blocks$[{"id": "b0", "type": "text", "html": "<p>Hi {{first_name}},</p>"}, {"id": "b1", "type": "text", "html": "<p>The {{showcase_name}} is tomorrow, {{showcase_day}}, at {{showcase_time}}.</p>"}, {"id": "b2", "type": "button", "text": "Join the showcase", "href": "{{join_url}}", "align": "left", "color": "#163D6D"}, {"id": "b3", "type": "text", "html": "<p>{{product_line}}</p>"}, {"id": "b4", "type": "button", "text": "{{button_label}}", "href": "{{page_url}}", "align": "left", "color": "#EE2A2E"}, {"id": "b5", "type": "text", "html": "<p>The calendar file is attached. Please don't forward the link, this one is for members only.</p>"}]$blocks$::jsonb,
array['first_name', 'showcase_name', 'showcase_day', 'showcase_time', 'slots_close_day', 'product_line', 'button_label', 'page_url', 'join_url'], true, true)
on conflict (key) do nothing;
