-- The website contact form only ever saved to contact_inquiries and listed the
-- row on /admin/contact. Nothing told anyone: by 2026-12-02, 30 messages sat as
-- "new", among them a prospect asking what it costs to exhibit.
--
-- submitContactInquiry (lib/actions/contact.ts) now emails each one to the
-- support address (platform_config.support_email) through triggerAutomation,
-- with reply-to set to the sender. This adds the send source and the template.
--
-- Authored as body_blocks (body_html is their compiled output, so the template
-- editor round-trips it). Every variable but sender_name_plain arrives
-- HTML-escaped from the action; the subject is plain text.

alter type trigger_source add value if not exists 'contact_form';

insert into message_templates (key, category, name, description, subject, body_html, body_blocks, variable_keys, is_system, is_transactional)
values (
  'contact_inquiry_received',
  'general',
  'Website contact form message',
  'Sent to the support address each time someone sends the website contact form. Replying goes straight to the sender. The message is also listed on /admin/contact.',
  'Website message from {{sender_name_plain}}',
  $body$<p><strong>{{sender_name}}</strong>{{sender_org_line}} sent a message through the website contact form.</p>
<p>Subject: {{inquiry_subject}}<br>Email: <a href="mailto:{{sender_email}}">{{sender_email}}</a></p>
<p>{{message_html}}</p>
<p>Reply to this email and it goes straight to them.</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#163D6D;">
        <a href="{{admin_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">Open Contact Inquiries</a>
      </td>
    </tr>
  </table>
</div>$body$,
  $blocks$[{"id": "who", "type": "text", "html": "<p><strong>{{sender_name}}</strong>{{sender_org_line}} sent a message through the website contact form.</p>"}, {"id": "meta", "type": "text", "html": "<p>Subject: {{inquiry_subject}}<br>Email: <a href=\"mailto:{{sender_email}}\">{{sender_email}}</a></p>"}, {"id": "message", "type": "text", "html": "<p>{{message_html}}</p>"}, {"id": "reply", "type": "text", "html": "<p>Reply to this email and it goes straight to them.</p>"}, {"id": "cta", "type": "button", "text": "Open Contact Inquiries", "href": "{{admin_url}}", "align": "left", "color": "#163D6D"}]$blocks$::jsonb,
  array['sender_name_plain', 'sender_name', 'sender_email', 'sender_org_line', 'inquiry_subject', 'message_html', 'admin_url'],
  true,
  true
)
on conflict (key) do nothing;
