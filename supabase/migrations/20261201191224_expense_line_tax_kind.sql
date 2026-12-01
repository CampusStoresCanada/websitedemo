-- Which tax an expense paid (Ewa, 2026-12-01: each expense needs its own tax
-- code in QuickBooks). On the line it is the claimant's choice from the
-- receipt; on the category it is fixed for every claim (the hotel is in
-- Toronto, so it is always Ontario HST). Only GST and HST: QST, PST and room
-- tax are part of the amount.
alter table public.expense_claim_lines
  add column tax_kind text check (tax_kind in ('gst', 'hst_on', 'hst_ns', 'hst_nb', 'hst_nl', 'hst_pe'));
alter table public.expense_program_categories
  add column tax_kind text check (tax_kind in ('gst', 'hst_on', 'hst_ns', 'hst_nb', 'hst_nl', 'hst_pe'));

update public.expense_program_categories c set tax_kind = 'hst_on'
from public.expense_programs p
where p.id = c.program_id and p.slug = 'travel-bursary-2027' and c.key = 'hotel';

comment on column public.expense_programs.qbo_tax_code_id is
  'Unused since 2026-12-01: each expense carries its own tax (expense_claim_lines.tax_kind).';
