-- The email that goes with CANCOLL's invoice (lib/actions/cancoll-billing.ts).
--
-- It was the members' invoice_issued template, which says any admin can pay it.
-- CANCOLL's people are not admins here, and they pay by EFT. Payment details
-- are typed into this template by staff (Admin, Comms, Templates), never here.
--
-- Authored as body_blocks (body_html is their compiled output, so the template
-- editor round-trips it).

insert into message_templates (key, category, name, description, subject, body_html, body_blocks, variable_keys, is_system, is_transactional)
values (
  'cancoll_invoice_issued',
  'renewal',
  'Billing: CANCOLL invoice',
  'Sent to CANCOLL with its invoice for the registrations it funds, with the registration report attached.',
  'Your Campus Stores Canada invoice for {{org_name}}',
  $body$<p>Hi {{contact_name}},</p>
<p>Campus Stores Canada has issued an invoice to {{org_name}}.</p>
<p>{{invoice_description}}<br>Amount: {{invoice_amount}}<br>Due: {{due_date}}<br>Our GST/HST number: 863750774RT0001</p>
<div style="text-align:left;margin:16px 0;">
  <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="left" style="margin:0;">
    <tr>
      <td style="border-radius:6px;background-color:#EE2A2E;">
        <a href="{{invoice_url}}" target="_blank" style="display:inline-block;padding:12px 28px;font-family:Calibri,'Segoe UI',-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">View and pay</a>
      </td>
    </tr>
  </table>
</div>$body$,
  $blocks$[{"id": "hi", "type": "text", "html": "<p>Hi {{contact_name}},</p>"}, {"id": "what", "type": "text", "html": "<p>Campus Stores Canada has issued an invoice to {{org_name}}.</p>"}, {"id": "detail", "type": "text", "html": "<p>{{invoice_description}}<br>Amount: {{invoice_amount}}<br>Due: {{due_date}}<br>Our GST/HST number: 863750774RT0001</p>"}, {"id": "cta", "type": "button", "text": "View and pay", "href": "{{invoice_url}}", "align": "left", "color": "#EE2A2E"}]$blocks$::jsonb,
  array['contact_name', 'org_name', 'invoice_description', 'invoice_amount', 'due_date', 'invoice_url'],
  true,
  true
)
on conflict (key) do nothing;
