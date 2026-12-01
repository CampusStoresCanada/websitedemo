import { stripe } from "./client";
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveOrgAdminEmails, resolveOrgPrimaryContactEmail } from "@/lib/supabase/user-lookup";
import { enqueueQBExport, enqueueQBExportRefund } from "@/lib/quickbooks/export";
import { getBillingConfig, getEffectivePolicy, getRenewalConfig, getProgramsConfig } from "@/lib/policy/engine";
import { computeMembershipAssessment } from "@/lib/membership/pricing";
import { settlePaidInvoiceMembership } from "@/lib/membership/renewal-activation";
import { effectiveProrationDiscountPct, applyDiscountPct } from "@/lib/policy/proration";
import { resolveMembershipStripeTaxRateId } from "@/lib/stripe/tax";
import { sendTransactional } from "@/lib/comms/send";
import { formatMemberFacingDate } from "@/lib/comms/format";
import { resolveRenewalRecipients } from "@/lib/renewal/jobs";
import { formatCents } from "@/lib/utils";
import { stripeAccountDay } from "@/lib/quickbooks/fiscal";
import type {
  Invoice,
  PaymentMethod,
  ProrationResult,
  ProrationRule,
} from "./types";

// ─────────────────────────────────────────────────────────────────
// Stripe Customer Management
// ─────────────────────────────────────────────────────────────────

/**
 * Create a Stripe customer for an org and store the ID.
 * Called when an org is approved and ready for invoicing.
 */
export async function createStripeCustomer(
  orgId: string,
  orgName: string,
  email: string
): Promise<string> {
  const db = createAdminClient();

  // Check if org already has a Stripe customer
  const { data: org } = await db
    .from("organizations")
    .select("stripe_customer_id")
    .eq("id", orgId)
    .single();

  if (org?.stripe_customer_id) {
    return org.stripe_customer_id;
  }

  // Create in Stripe
  const customer = await stripe.customers.create({
    name: orgName,
    email,
    metadata: { org_id: orgId },
  });

  // Store on org
  await db
    .from("organizations")
    .update({ stripe_customer_id: customer.id })
    .eq("id", orgId);

  return customer.id;
}

/**
 * Ensure an org has a Stripe customer ID, creating one if needed.
 *
 * Billing correspondence (Stripe invoice emails, hosted invoice page) must
 * reach the org_admin's own login email, not organizations.email — that
 * column is the public "Store Contact" address shown on the org page
 * (see components/org/MemberProfile.tsx), a different audience. Falls back
 * to organizations.email, then to a real contact on file, only if the org
 * has no active org_admin yet.
 */
export async function ensureStripeCustomer(
  orgId: string
): Promise<string> {
  const db = createAdminClient();

  const { data: org } = await db
    .from("organizations")
    .select("stripe_customer_id, name, email")
    .eq("id", orgId)
    .single();

  if (!org) throw new Error(`Organization ${orgId} not found`);

  const adminEmails = await resolveOrgAdminEmails(db, orgId);
  const billingEmail =
    adminEmails[0] ?? org.email ?? (await resolveOrgPrimaryContactEmail(db, orgId)) ?? "";

  if (org.stripe_customer_id) {
    // Keep the Stripe customer's email current — it may have been created
    // before the org had an org_admin, or with the old public-email source.
    if (billingEmail) {
      await stripe.customers.update(org.stripe_customer_id, { email: billingEmail });
    }
    return org.stripe_customer_id;
  }

  return createStripeCustomer(orgId, org.name, billingEmail);
}

// ─────────────────────────────────────────────────────────────────
// Proration
// ─────────────────────────────────────────────────────────────────

/**
 * Calculate proration discount based on policy rules and join date.
 *
 * Policy billing.proration_rules is an array like:
 *   [{ after_month_day: "02-01", discount_pct: 50 },
 *    { after_month_day: "06-01", discount_pct: 75 }]
 *
 * If startDate is after the cutoff in the current billing year,
 * the highest applicable discount is applied.
 */
export async function applyProration(
  baseAmountCents: number,
  startDate: Date
): Promise<ProrationResult> {
  const [billing, renewal] = await Promise.all([getBillingConfig(), getRenewalConfig()]);
  const rules = billing.proration_rules as ProrationRule[];

  const applicableDiscount = effectiveProrationDiscountPct(
    rules,
    renewal.cycle_start_month_day,
    renewal.pre_renewal_skip_stub_days,
    startDate
  );

  if (applicableDiscount === 0) {
    return { amountCents: baseAmountCents, discountPct: 0 };
  }

  return {
    amountCents: applyDiscountPct(baseAmountCents, applicableDiscount),
    discountPct: applicableDiscount,
  };
}

// ─────────────────────────────────────────────────────────────────
// Invoice Creation
// ─────────────────────────────────────────────────────────────────

/**
 * The flat Vendor Partner annual rate, in cents, from policy.
 * Shared by the invoice path here and per-org cart pricing in
 * lib/actions/conference-commerce.ts, so both quote the same number.
 */
export async function getPartnershipRateCents(): Promise<number> {
  const billing = await getBillingConfig();
  return Math.round(billing.partnership_rate * 100);
}

/**
 * CSC's own tax registration (the GST/HST number) as Stripe holds it, to print
 * on an invoice that charges tax. Stripe does not add it to an invoice made
 * through the API unless it is asked to.
 */
export async function accountTaxIds(): Promise<string[]> {
  const { data } = await stripe.taxIds.list({ limit: 10 });
  return data.filter((t) => t.type === "ca_gst_hst").map((t) => t.id);
}

/**
 * When a sent invoice falls due: 30 days from when it goes out, or a date CSC
 * agreed to instead (Kivuto, 2026-11: invoiced in November, due January 1,
 * when their fiscal year opens).
 *
 * The one place an invoice's terms are set, for every invoice the site sends.
 * Stripe takes the date only while the invoice is a draft, so it has to be
 * chosen here, at creation. A date is due all that day, so it is pinned to
 * the middle of that day in the Stripe account's timezone, which keeps the
 * same calendar date wherever it is shown.
 */
export function stripeDueTerms(
  dueDate?: string | null
): { days_until_due: number } | { due_date: number } {
  if (!dueDate) return { days_until_due: 30 };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    throw new Error(`Due date must be YYYY-MM-DD, got "${dueDate}".`);
  }
  if (dueDate <= stripeAccountDay(new Date())) {
    throw new Error(`Due date ${dueDate} has to be after today.`);
  }
  return { due_date: Math.floor(Date.parse(`${dueDate}T19:00:00Z`) / 1000) };
}

/**
 * Create an invoice for an org, priced according to its membership
 * program (lib/policy/types.ts — MembershipProgramDef). Replaces what
 * used to be two separately-implemented functions
 * (createMembershipInvoice/createPartnershipInvoice) that were ~90%
 * identical plumbing and diverged only in price resolution — that
 * divergence is now the only branch here, on `program.billing.mode`:
 * "metric_engine" resolves price via the already program-agnostic
 * computeMembershipAssessment (FTE tiers, single-metric tiers, or a
 * linear formula, per policy), "flat_rate" uses a fixed rate.
 */
export async function createProgramInvoice(
  orgId: string,
  options?: {
    applyProrationFromDate?: Date;
    billingPeriodStart?: string;
    billingPeriodEnd?: string;
    policySetId?: string;
    /** A due date CSC agreed to (YYYY-MM-DD); otherwise 30 days. See stripeDueTerms. */
    dueDate?: string;
  }
): Promise<Invoice> {
  const db = createAdminClient();
  const [billing, programs] = await Promise.all([getBillingConfig(), getProgramsConfig()]);

  const { data: org, error: orgError } = await db
    .from("organizations")
    .select("id, name, type, province, country, memberships(program_key)")
    .eq("id", orgId)
    .single();

  if (orgError || !org) {
    throw new Error(`Organization ${orgId} not found`);
  }

  // Phase 4 Stage 2: resolve which program to invoice from the org's
  // `memberships` row — the entity that now holds that fact — rather than
  // from `organizations.type`. Falls back to the type lookup when the
  // membership data can't answer it unambiguously (no row yet, or an org
  // holding several memberships, which the schema permits but nothing in
  // CSC's data produces today), so behavior is preserved either way.
  const membershipPrograms = programs.filter((p) =>
    (org.memberships ?? []).some((m) => m.program_key === p.key)
  );
  const program =
    membershipPrograms.length === 1
      ? membershipPrograms[0]
      : programs.find((p) => p.orgTypeValue === org.type);

  if (!program) {
    throw new Error(`Organization ${orgId} has type "${org.type}", which matches no configured membership program`);
  }

  // 1. Resolve the base price and description for this program's billing mode.
  // Description text uses invoiceType (e.g. "Membership"/"Partnership" — the
  // transaction type), not program.label (e.g. "Member"/"Vendor Partner" —
  // the org's display name), matching what these invoices have always said.
  const invoiceTypeLabel = program.invoiceType.charAt(0).toUpperCase() + program.invoiceType.slice(1);
  let baseCents: number;
  let priceDescription: string;
  let assessment: Awaited<ReturnType<typeof computeMembershipAssessment>> | null = null;

  if (program.billing.mode === "metric_engine") {
    assessment = await computeMembershipAssessment(orgId, {
      policySetId: options?.policySetId,
      billingPeriodStart: options?.billingPeriodStart,
    });

    if (assessment.assessmentStatus === "manual_required") {
      throw new Error(
        `Membership assessment requires manual override for organization ${orgId}`
      );
    }

    baseCents = assessment.computedAmountCents;
    priceDescription = `${invoiceTypeLabel} - ${assessment.explanation}`;
  } else {
    baseCents = program.billing.rateCents;
    priceDescription = `${invoiceTypeLabel} ($${(baseCents / 100).toFixed(2)})`;
  }

  // 2. Apply proration if requested
  let finalCents = baseCents;
  let prorationPct = 0;
  let originalCents: number | null = null;

  if (options?.applyProrationFromDate) {
    const proration = await applyProration(baseCents, options.applyProrationFromDate);
    finalCents = proration.amountCents;
    prorationPct = proration.discountPct;
    if (prorationPct > 0) {
      originalCents = baseCents;
    }
  }

  // 3. Ensure Stripe customer exists
  const stripeCustomerId = await ensureStripeCustomer(orgId);

  // 3b. Resolve the buyer's-own-province tax rate — dues are taxed by the
  // org's own location, not CSC's (see lib/stripe/tax.ts).
  if (!org.province) {
    throw new Error(
      `"${org.name}" has no province on file — cannot determine its tax rate. Set it before invoicing.`
    );
  }
  const taxRateId = await resolveMembershipStripeTaxRateId(db, org.province);

  // 4. Create Stripe invoice
  const stripeInvoice = await stripe.invoices.create({
    customer: stripeCustomerId,
    collection_method: "send_invoice",
    ...stripeDueTerms(options?.dueDate),
    currency: billing.currency.toLowerCase(),
    metadata: { org_id: orgId, invoice_type: program.invoiceType },
  });

  await stripe.invoiceItems.create({
    customer: stripeCustomerId,
    invoice: stripeInvoice.id,
    amount: finalCents,
    currency: billing.currency.toLowerCase(),
    description: `${priceDescription}${prorationPct > 0 ? `, ${prorationPct}% prorated` : ""}`,
    tax_rates: [taxRateId],
  });

  // Stripe computes tax as soon as a taxed line item is added, even on a
  // draft invoice — read it back rather than hand-computing from the rate
  // table, so our local total_cents always matches what Stripe (and later
  // QBO, once paid) actually shows.
  const taxedInvoice = await stripe.invoices.retrieve(stripeInvoice.id);
  const taxAmountCents = taxedInvoice.total - taxedInvoice.subtotal;
  const totalCents = taxedInvoice.total;

  // 5. Insert local invoice record
  const description = prorationPct > 0
    ? `${priceDescription} (${prorationPct}% prorated)`
    : priceDescription;

  const { data: invoice, error: insertError } = await db
    .from("invoices")
    .insert({
      organization_id: orgId,
      type: program.invoiceType,
      description,
      amount_cents: finalCents,
      currency: billing.currency,
      tax_amount_cents: taxAmountCents,
      total_cents: totalCents,
      proration_discount_pct: prorationPct,
      original_amount_cents: originalCents,
      status: "draft",
      stripe_invoice_id: stripeInvoice.id,
      stripe_customer_id: stripeCustomerId,
      billing_period_start: options?.billingPeriodStart ?? null,
      billing_period_end: options?.billingPeriodEnd ?? null,
      metadata: assessment
        ? {
            policy_set_id: assessment.policySetId,
            membership_assessment_id: assessment.id,
            assessment_status: assessment.assessmentStatus,
          }
        : null,
    })
    .select()
    .single();

  if (insertError || !invoice) {
    throw new Error(`Failed to insert invoice: ${insertError?.message}`);
  }

  return invoice as unknown as Invoice;
}

/**
 * Finalize a draft Stripe invoice and tell the org's admins it is ready.
 * This transitions the local invoice status to 'invoiced'.
 *
 * ⛔ The email is OURS, to every active org admin — never Stripe's
 * `sendInvoice`. Stripe can only mail the customer's one address (the oldest
 * admin), and an org is one Stripe customer however many admins it has. Our
 * email links to /org/billing, whose Pay button puts the clicking admin on the
 * customer first (openInvoicePayment), so the receipt reaches whoever paid.
 *
 * `notify: false` finalizes without emailing anyone. The invoice is otherwise
 * completely normal — it is finalized, it carries its balance, its PDF and
 * hosted payment URL are captured — so the member still owes the money and can
 * still pay from /org/billing. This exists for the renewal notification pause.
 */
export async function finalizeAndSendInvoice(
  invoiceId: string,
  options: { notify?: boolean } = {}
): Promise<{ success: boolean; error?: string; hostedInvoiceUrl?: string | null }> {
  const notify = options.notify ?? true;
  const db = createAdminClient();

  const { data: invoice } = await db
    .from("invoices")
    .select("id, stripe_invoice_id, status")
    .eq("id", invoiceId)
    .single();

  if (!invoice) return { success: false, error: "Invoice not found" };
  if (invoice.status !== "draft") {
    return { success: false, error: `Cannot send invoice in ${invoice.status} status` };
  }
  if (!invoice.stripe_invoice_id) {
    return { success: false, error: "No Stripe invoice linked" };
  }

  // The finalized invoice already has invoice_pdf/hosted_invoice_url
  // populated, so we capture them here rather than fetching live later.
  const finalized = await stripe.invoices.finalizeInvoice(invoice.stripe_invoice_id);

  // Update local status
  await db
    .from("invoices")
    .update({
      status: "invoiced",
      invoice_pdf_url: finalized.invoice_pdf ?? null,
      hosted_invoice_url: finalized.hosted_invoice_url ?? null,
      // The date Stripe fixed at finalization, from stripeDueTerms. Until
      // 2026-11-12 nothing wrote it, so every invoice row had none: the issued
      // email's "Due:" line was blank and QuickBooks got no due date.
      due_date: finalized.due_date ? stripeAccountDay(new Date(finalized.due_date * 1000)) : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", invoiceId);

  // Issued, so it goes to QuickBooks now, dated today, whether or not anyone
  // is emailed: a paused notification still leaves a real invoice the member
  // owes. The payment follows on the paid event.
  await enqueueQBExport(invoiceId);

  if (notify) await notifyInvoiceIssued(invoiceId, finalized.hosted_invoice_url ?? null);

  // The pay link, exactly as Stripe issued it. Never build one from the
  // invoice id: `invoice.stripe.com/i/<in_…>` is not a real URL and opens
  // Stripe's "Invoice not found" page.
  return { success: true, hostedInvoiceUrl: finalized.hosted_invoice_url ?? null };
}

/**
 * The "your invoice is ready" email, to every active org admin.
 *
 * Admins are sent to /org/billing for this invoice, where the Pay button
 * records who is paying. An org with no admin yet falls back to the same
 * addresses renewal mail uses; those people cannot open /org/billing, so they
 * get Stripe's pay link directly. A failed send is logged, never thrown: the
 * invoice is already finalized and stays payable from /org/billing.
 */
async function notifyInvoiceIssued(invoiceId: string, hostedInvoiceUrl: string | null): Promise<void> {
  try {
    const db = createAdminClient();
    const { data: invoice } = await db
      .from("invoices")
      .select("organization_id, description, total_cents, due_date, organizations(name, email)")
      .eq("id", invoiceId)
      .single();
    if (!invoice?.organization_id || !invoice.organizations) return;
    const org = invoice.organizations;

    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
    const billingUrl = `${appUrl}/org/billing?org=${invoice.organization_id}&invoice=${invoiceId}`;
    const admins = await resolveOrgAdminEmails(db, invoice.organization_id);
    const recipients = admins.length
      ? admins.map((to) => ({ to, url: billingUrl }))
      : (await resolveRenewalRecipients(db, invoice.organization_id, org.email)).map((to) => ({
          to,
          url: hostedInvoiceUrl ?? billingUrl,
        }));

    for (const { to, url } of recipients) {
      const sent = await sendTransactional({
        templateKey: "invoice_issued",
        to,
        variables: {
          contact_name: `${org.name} team`,
          org_name: org.name,
          invoice_description: invoice.description ?? "",
          invoice_amount: formatCents(invoice.total_cents),
          due_date: formatMemberFacingDate(invoice.due_date),
          invoice_url: url,
        },
      });
      if (!sent.success) {
        console.error(`[billing] invoice_issued to ${to} for invoice ${invoiceId} failed: ${sent.error}`);
      }
    }
  } catch (err) {
    console.error(`[billing] invoice_issued for invoice ${invoiceId} failed:`, err);
  }
}

/**
 * Put the person about to pay on the org's Stripe customer, so Stripe's
 * payment receipt goes to them. Still one customer per org: only its email
 * moves. Called by the /org/billing Pay button and when an application's
 * approval email hands the applicant a pay link.
 */
export async function setInvoicePayer(invoiceId: string, email: string): Promise<void> {
  const db = createAdminClient();
  const { data: invoice } = await db
    .from("invoices")
    .select("stripe_customer_id, organizations(stripe_customer_id)")
    .eq("id", invoiceId)
    .single();
  const customerId = invoice?.stripe_customer_id ?? invoice?.organizations?.stripe_customer_id;
  if (!customerId) return;
  await stripe.customers.update(customerId, { email });
}

// ─────────────────────────────────────────────────────────────────
// Refunds
// ─────────────────────────────────────────────────────────────────

/**
 * Process a full refund for an invoice.
 * Validates refund eligibility via policy renewal.refund_window_days.
 */
export async function processRefund(
  invoiceId: string,
  reason: string
): Promise<{ success: boolean; error?: string }> {
  const db = createAdminClient();

  // 1. Load invoice
  const { data: invoice } = await db
    .from("invoices")
    .select("*")
    .eq("id", invoiceId)
    .single();

  if (!invoice) return { success: false, error: "Invoice not found" };
  if (invoice.status !== "paid") {
    return { success: false, error: `Cannot refund invoice in ${invoice.status} status` };
  }

  // 2. Check refund window
  const refundWindowDays = await getEffectivePolicy<number>(
    "renewal.refund_window_days",
    "number"
  );

  if (invoice.paid_at) {
    const paidAt = new Date(invoice.paid_at);
    const daysSincePaid =
      (Date.now() - paidAt.getTime()) / (1000 * 60 * 60 * 24);

    if (daysSincePaid > refundWindowDays) {
      return {
        success: false,
        error: `Refund window expired (${refundWindowDays} days). Paid ${Math.floor(daysSincePaid)} days ago.`,
      };
    }
  }

  // 3. Process Stripe refund
  //
  // No payment intent means there is no Stripe payment to reverse. That is the
  // NORMAL case here, not an edge case: CSC collects most dues by cheque and
  // EFT, and those invoices are marked paid out of band in Stripe, so they
  // carry amount_paid = 0 and no charge. 91 of 100 paid invoices looked like
  // this when Langara College was refunded in 2026-09.
  //
  // This used to fall through the `if` and still run step 4, stamping the
  // invoice refunded_full for the full amount. The result was a $551.25 refund
  // that existed only in our database: no money moved, Stripe still showed the
  // invoice paid, and step 5 was skipped too, so QuickBooks kept the income
  // with nothing to reverse it. Returning an out-of-band payment is a manual
  // finance action, so say so and change nothing.
  if (!invoice.stripe_payment_intent_id) {
    return {
      success: false,
      error:
        "This invoice was paid out of band (cheque/EFT), so there is no Stripe payment to refund. " +
        "Return the funds through the original channel and post a credit memo in QuickBooks.",
    };
  }

  let stripeRefundId: string | null = null;
  {
    try {
      const refund = await stripe.refunds.create({
        payment_intent: invoice.stripe_payment_intent_id,
        reason: "requested_by_customer",
        metadata: { invoice_id: invoiceId, reason },
      });
      stripeRefundId = refund.id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Stripe refund failed";
      return { success: false, error: msg };
    }
  }

  // 4. Update local invoice
  await db
    .from("invoices")
    .update({
      status: "refunded_full",
      refunded_at: new Date().toISOString(),
      refund_amount_cents: invoice.total_cents,
      updated_at: new Date().toISOString(),
    })
    .eq("id", invoiceId);

  // stripe_refund_id is the idempotency key on qbo_membership_refund_queue —
  // if the charge.refunded webhook also fires for this same refund, that
  // enqueue is a no-op.
  if (stripeRefundId) {
    await enqueueQBExportRefund(invoiceId, stripeRefundId, invoice.total_cents);
  }

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Payment Methods
// ─────────────────────────────────────────────────────────────────

/**
 * Save a payment method from a Stripe setup intent.
 */
export async function savePaymentMethod(
  orgId: string,
  stripePaymentMethodId: string,
  stripeCustomerId: string
): Promise<PaymentMethod> {
  const db = createAdminClient();

  // Fetch card details from Stripe
  const pm = await stripe.paymentMethods.retrieve(stripePaymentMethodId);

  const { data, error } = await db
    .from("payment_methods")
    .insert({
      organization_id: orgId,
      stripe_payment_method_id: stripePaymentMethodId,
      stripe_customer_id: stripeCustomerId,
      card_brand: pm.card?.brand ?? null,
      card_last4: pm.card?.last4 ?? null,
      card_exp_month: pm.card?.exp_month ?? null,
      card_exp_year: pm.card?.exp_year ?? null,
      is_default: true,
    })
    .select()
    .single();

  if (error || !data) {
    throw new Error(`Failed to save payment method: ${error?.message}`);
  }

  // Unset other defaults for this org
  await db
    .from("payment_methods")
    .update({ is_default: false, updated_at: new Date().toISOString() })
    .eq("organization_id", orgId)
    .neq("id", data.id);

  return data as unknown as PaymentMethod;
}

// ─────────────────────────────────────────────────────────────────
// Out-of-Band Payment (QuickBooks / Manual)
// ─────────────────────────────────────────────────────────────────

/**
 * Mark an invoice as paid outside of Stripe (e.g., cheque via QuickBooks).
 * Suppresses Stripe reminder emails if a linked Stripe invoice exists, and
 * settles the payment into the org's membership state.
 *
 * That last part used to be missing: this path flipped the invoice row and
 * stopped there, so a renewal settled by cheque or EFT left
 * membership_expires_at untouched — the org read "paid" with no year bought,
 * and every expiry-driven surface (the conference renewal gate, election
 * eligibility) still treated them as owing. It now runs the same
 * settlePaidInvoiceMembership() the Stripe webhook does.
 *
 * Activation is keyed on the Stripe invoice id where one exists, so this and
 * a late-arriving `invoice.paid` for the same invoice dedupe against each
 * other instead of activating twice.
 */
export async function markInvoicePaidOutOfBand(
  invoiceId: string,
  source: "quickbooks" | "manual",
  externalPaymentId: string,
  paidAt: string
): Promise<{ success: boolean; error?: string; activationError?: string }> {
  const db = createAdminClient();

  // 1. Load invoice
  const { data: invoice } = await db
    .from("invoices")
    .select("*")
    .eq("id", invoiceId)
    .single();

  if (!invoice) return { success: false, error: "Invoice not found" };

  // Check it hasn't already been settled
  if (["paid", "refunded_full", "refunded_partial", "voided"].includes(invoice.status)) {
    return {
      success: false,
      error: `Invoice already in terminal status: ${invoice.status}`,
    };
  }

  const now = new Date().toISOString();

  // 2. Update local invoice
  await db
    .from("invoices")
    .update({
      status: "paid",
      payment_source: source,
      external_payment_id: externalPaymentId,
      paid_out_of_band_at: paidAt,
      paid_at: paidAt,
      reminder_suppressed_at: now,
      updated_at: now,
    })
    .eq("id", invoiceId);

  // 3. If Stripe invoice exists, void it to stop reminder emails
  if (invoice.stripe_invoice_id) {
    try {
      const stripeInv = await stripe.invoices.retrieve(
        invoice.stripe_invoice_id
      );
      // Can only void open invoices; draft invoices can be deleted
      if (stripeInv.status === "open") {
        await stripe.invoices.voidInvoice(invoice.stripe_invoice_id);
      } else if (stripeInv.status === "draft") {
        // Mark as void locally; Stripe draft invoices don't send reminders
        // but we can delete them to keep Stripe clean
        await stripe.invoices.del(invoice.stripe_invoice_id);
      }
    } catch {
      // Non-fatal: local record is already marked paid.
      // Stripe invoice state is secondary.
      console.warn(
        `Failed to void/delete Stripe invoice ${invoice.stripe_invoice_id} for out-of-band payment`
      );
    }
  }

  // 4. Settle into membership state — advance the expiry for invoices that
  // carry a billing period, lift grace for those that don't. Deliberately
  // does not fail the settlement: the money is real and the invoice is
  // already marked paid, so an activation problem is reported alongside
  // success rather than unwinding it.
  const settlement = await settlePaidInvoiceMembership({
    organizationId: invoice.organization_id,
    invoiceId: invoice.id,
    billingPeriodStart: invoice.billing_period_start,
    billingPeriodEnd: invoice.billing_period_end,
    triggeredBy: "out_of_band",
    idempotencyKey: invoice.stripe_invoice_id ?? `invoice:${invoice.id}`,
    metadata: { payment_source: source, external_payment_id: externalPaymentId },
  });

  return settlement.error
    ? { success: true, activationError: settlement.error }
    : { success: true };
}
