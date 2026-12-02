-- The help line in seven email templates pointed at info@campusstorescanada.ca.
-- That domain does not exist (NXDOMAIN on Google DNS, measured 2026-12-02), so
-- anyone who wrote to it got a bounce. CSC's mail is info@campusstores.ca,
-- which the contact page and every email footer already use.
--
-- Affected: conference_registration_confirmation, conference_order_updated,
-- conference_checklist_reminder, directory_visibility_ask, org_user_added_to_org,
-- org_user_reactivated, org_user_role_changed.
--
-- conference_order_updated is authored as ContentBlock[] (body_blocks), so the
-- address is replaced there as well as in its compiled body_html; the others
-- are raw-HTML templates with no blocks.
update public.message_templates
set body_html = replace(body_html, 'info@campusstorescanada.ca', 'info@campusstores.ca'),
    body_blocks = case
      when body_blocks is null then null
      else replace(body_blocks::text, 'info@campusstorescanada.ca', 'info@campusstores.ca')::jsonb
    end
where body_html like '%info@campusstorescanada.ca%'
   or body_blocks::text like '%info@campusstorescanada.ca%';

-- The checklist reminder also carried em dashes in member copy: one in its
-- subject and one in its closing line. Its subject lines include questions
-- ("Is your name spelled right?"), so the suffix goes in brackets rather than
-- after a colon.
update public.message_templates
set subject = replace(
      subject,
      '{{headline_action}} — your {{conference_year}} conference list',
      '{{headline_action}} (your {{conference_year}} conference list)'
    ),
    body_html = replace(
      body_html,
      'these reminders stop automatically — no further action needed.',
      'these reminders stop automatically. There is nothing else you need to do.'
    )
where key = 'conference_checklist_reminder';
