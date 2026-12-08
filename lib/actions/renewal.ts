"use server";

import { requireAuthenticated, canManageOrganization, isGlobalAdmin } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { transitionMembershipState } from "@/lib/membership/state-machine";
import { createProgramInvoice, finalizeAndSendInvoice, setInvoicePayer } from "@/lib/stripe/billing";
import { stripe } from "@/lib/stripe/client";
import { computeNewExpiresAt, isRenewalWindowOpen } from "@/lib/membership/renewal-activation";
import { getActivePolicySet, getRenewalConfig } from "@/lib/policy/engine";
import { sendTransactional } from "@/lib/comms/send";
import { formatMemberFacingDate } from "@/lib/comms/format";
import { resolveRenewalRecipients } from "@/lib/renewal/jobs";
import { resolveOptOutScope } from "@/lib/renewal/opt-out-scope";
import { logAuditEventSafe } from "@/lib/ops/audit";
import { ORG_TYPE } from "@/lib/constants/org-types";
import { logRenewalContact } from "@/lib/renewal/outreach";
import { resolveBoardRenewalWindow } from "@/lib/renewal/board-report";
import type { Json } from "@/lib/database.types";

// ─────────────────────────────────────────────────────────────────
// Opt Out of Renewal
// ─────────────────────────────────────────────────────────────────

/**
 * Allows an org admin (or global admin) to decline the organization's NEXT
 * renewal. It never touches coverage they have already paid for.
 *
 * With coverage still in force (membership_expires_at in the future):
 *   1. Records an opt_out event against the cycle that begins when the
 *      current term ends
 *   2. Leaves status, invoices and money exactly as they are
 *
 * With no coverage left (expired, or in grace having never paid):
 *   1. Voids any unpaid invoice for that cycle (local + Stripe)
 *   2. Records the opt_out event
 *   3. Transitions org to "canceled" via state machine
 *
 * Neither path issues a refund. See the note in the body.
 *
 * The caller must be an org_admin for the given organization or a
 * global admin / super_admin.
 */
export async function optOutOfRenewal(
  orgId: string,
  reason: string
): Promise<{ success: boolean; error?: string }> {
  // ── Auth ──────────────────────────────────────────────────────
  const auth = await requireAuthenticated();
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const { ctx } = auth;
  if (!isGlobalAdmin(ctx.globalRole) && !canManageOrganization(ctx, orgId)) {
    return { success: false, error: "Not authorized for this organization" };
  }

  const db = createAdminClient();

  // ── Load org ──────────────────────────────────────────────────
  const { data: org, error: orgErr } = await db
    .from("organizations")
    .select("id, name, email, membership_status, membership_expires_at")
    .eq("id", orgId)
    .single();

  if (orgErr || !org) {
    return { success: false, error: "Organization not found" };
  }

  // Only active, grace, or reactivated orgs can opt out
  const optOutableStatuses = ["active", "grace", "reactivated"];
  if (!optOutableStatuses.includes(org.membership_status ?? "")) {
    return {
      success: false,
      error: `Cannot opt out from status "${org.membership_status}". Org must be active, grace, or reactivated.`,
    };
  }

  // ── Which cycle is the member opting out of? ──────────────────
  // The rule itself lives in lib/renewal/opt-out-scope.ts, with the Langara
  // case that forced it. Short version: an opt-out declines the NEXT thing we
  // would bill for, and never touches coverage already paid for.
  const now = new Date();
  const todayISO = now.toISOString().split("T")[0];
  const { coverageInForce, renewalYear } = resolveOptOutScope(
    org.membership_expires_at,
    todayISO
  );
  const expiresAt = org.membership_expires_at?.split("T")[0] ?? null;

  // ── Check for duplicate opt-out this year ─────────────────────
  const { data: existing } = await db
    .from("renewal_events")
    .select("id")
    .eq("organization_id", orgId)
    .eq("renewal_year", renewalYear)
    .eq("event_type", "opt_out")
    .limit(1);

  if (existing && existing.length > 0) {
    return {
      success: false,
      error: "Organization has already opted out for this renewal period.",
    };
  }

  // ── Void only invoices for the cycle being opted out of ───────
  // A member with coverage still in force keeps every invoice they have —
  // including the paid one funding the current term. Only an unpaid invoice
  // for the cycle we are being told not to bill gets voided.
  let voidedInvoiceId: string | null = null;

  if (!coverageInForce) {
    const { data: pendingInvoices } = await db
      .from("invoices")
      .select("id, status, stripe_invoice_id, paid_at, total_cents")
      .eq("organization_id", orgId)
      .in("status", ["invoiced", "pending_settlement", "draft"])
      .order("created_at", { ascending: false });

    for (const inv of pendingInvoices ?? []) {
      await db
        .from("invoices")
        .update({
          status: "voided",
          updated_at: new Date().toISOString(),
        })
        .eq("id", inv.id);

      // Void/delete the Stripe invoice if it exists
      if (inv.stripe_invoice_id) {
        try {
          const stripeInvoice = await stripe.invoices.retrieve(
            inv.stripe_invoice_id
          );
          if (stripeInvoice.status === "open") {
            await stripe.invoices.voidInvoice(inv.stripe_invoice_id);
          } else if (stripeInvoice.status === "draft") {
            await stripe.invoices.del(inv.stripe_invoice_id);
          }
        } catch (err) {
          console.error(
            `[opt-out] Failed to void Stripe invoice ${inv.stripe_invoice_id}:`,
            err
          );
          // Continue — local state is already voided
        }
      }

      voidedInvoiceId = inv.id;
    }
  }

  // No refund is issued here, by design. Returning money is a deliberate
  // finance decision with an accounting entry behind it, not a side effect of
  // a member setting a preference. The old code called processRefund() from
  // this path; for Langara that marked a $551.25 invoice refunded_full while
  // moving no money and writing nothing to QuickBooks, because the payment had
  // arrived out of band and there was no Stripe charge to reverse.

  // ── Record opt-out event ──────────────────────────────────────
  await db.from("renewal_events").insert({
    organization_id: orgId,
    renewal_year: renewalYear,
    event_type: "opt_out" as const,
    invoice_id: voidedInvoiceId,
    metadata: JSON.parse(
      JSON.stringify({
        reason,
        actor_id: ctx.userId,
        voided_invoice_id: voidedInvoiceId,
        refunded_invoice_id: null,
        from_status: org.membership_status,
        coverage_in_force: coverageInForce,
        coverage_through: expiresAt,
      })
    ) as Json,
  });

  // ── Transition only when there is no coverage left ────────────
  // An in-force member stays exactly as they are. The opt_out event above is
  // the whole record, and renewalReminderRun reads it to skip them when the
  // cycle they declined comes around.
  if (!coverageInForce) {
    const transitionResult = await transitionMembershipState(
      orgId,
      "canceled",
      "user",
      ctx.userId,
      `Opt-out: ${reason}`
    );

    if (!transitionResult.success) {
      return {
        success: false,
        error: `Opt-out recorded but state transition failed: ${transitionResult.error}`,
      };
    }
  }

  const optOutRecipients = await resolveRenewalRecipients(db, org.id, org.email);
  for (const to of optOutRecipients) {
    await sendTransactional({
      templateKey: "opt_out_confirmation",
      to,
      variables: {
        contact_name: org.name,
        org_name: org.name,
        refund_processed: false,
        effective_date: org.membership_expires_at?.split("T")[0] ?? "",
      },
    });
  }

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Undo a cancellation
// ─────────────────────────────────────────────────────────────────

/**
 * Puts a canceled organization back to active. For correcting a cancellation
 * that should not have happened, nothing else.
 *
 * This exists because there was no way to undo one. `canceled -> active` has
 * always been a legal transition (lib/membership/types.ts) but every caller of
 * transitionMembershipState was a cron, the Stripe webhook, or the application
 * flow, so a mistaken cancellation could only be corrected by writing to
 * `organizations` directly, which skips the audit row. Langara College
 * (2026-09) is the case: an opt-out cancelled a paid, in-force membership, and
 * putting it right needed an audited path that did not exist.
 *
 * Deliberately NOT a re-enrolment tool. It refuses an org with no coverage
 * left, because someone who genuinely lapsed rejoins by being invoiced and
 * paying, and that payment already flips them canceled -> active through the
 * webhook. Reviving an expired org here would only park them in `active` for
 * the grace cron to knock straight back out, with no money behind it.
 *
 * Global admins only. An org's own admin cannot un-cancel themselves.
 */
export async function reviveMembership(
  orgId: string,
  reason: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const { ctx } = auth;
  if (!isGlobalAdmin(ctx.globalRole)) {
    return { success: false, error: "Only a global admin can revive a membership" };
  }

  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    // The audit row is the whole point. A blank reason makes a corrected
    // record indistinguishable from an unexplained one later.
    return { success: false, error: "A reason is required" };
  }

  const db = createAdminClient();

  const { data: org, error: orgErr } = await db
    .from("organizations")
    .select("id, name, membership_status, membership_expires_at")
    .eq("id", orgId)
    .single();

  if (orgErr || !org) {
    return { success: false, error: "Organization not found" };
  }

  if (org.membership_status !== "canceled") {
    return {
      success: false,
      error: `Only a canceled organization can be revived. This one is "${org.membership_status}".`,
    };
  }

  const todayISO = new Date().toISOString().split("T")[0];
  const expiresAt = org.membership_expires_at?.split("T")[0] ?? null;
  if (!expiresAt || expiresAt < todayISO) {
    return {
      success: false,
      error:
        "This organization has no paid coverage left, so there is nothing to restore. " +
        "Invoice them and let the payment reactivate the membership.",
    };
  }

  const transitionResult = await transitionMembershipState(
    orgId,
    "active",
    "admin",
    ctx.userId,
    trimmedReason,
    { revived_from: "canceled", coverage_through: expiresAt }
  );

  if (!transitionResult.success) {
    return { success: false, error: transitionResult.error };
  }

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Revive a lapsed member into grace
// ─────────────────────────────────────────────────────────────────

/**
 * Put a canceled organization back into `grace` — the move for a former
 * member who is rejoining, made before any money has arrived. Also admits a
 * newly approved partner the same way, when CSC has agreed they pay later
 * (approved → grace; an exception, not how approval normally works).
 *
 * reviveMembership above is the other half of the pair and deliberately
 * refuses this case: it only un-does a cancellation that should not have
 * happened, for an org whose paid coverage is still running. An org with no
 * coverage left has nothing to restore, and parking it in `active` unpaid
 * would be a lie the grace cron cannot even see (it filters
 * `membership_expires_at is not null`, so a long-lapsed org would sit there
 * unbilled and unpoliced indefinitely).
 *
 * `grace` is the honest state for "back in, not yet paid", and every
 * downstream consumer already understands it, which is why this needed one
 * new transition and nothing else:
 *
 *   - ACCESS_ACTIVE_STATUSES (lib/contacts/login-policy.ts) contains grace, so
 *     portal and Circle access come back — and, importantly, a successor org
 *     admin becomes appointable. That gate is what made an admin handover at a
 *     lapsed org impossible: appointing one requires an active membership,
 *     while the outgoing admin could not be demoted either, because
 *     changeOrgUserRole refuses to remove the last one.
 *   - renewableStatuses in renewMembershipNow contains grace, so the ordinary
 *     Renew Now button raises the invoice. No separate admin billing path, and
 *     the amount and coverage dates come from the same place as every other
 *     renewal.
 *   - The grace job (lib/renewal/jobs.ts) keys off grace_period_started_at,
 *     which the RPC sets on entry, so the normal grace → locked clock runs
 *     even with no expiry on file.
 *   - settlePaidInvoiceMembership lifts grace → active when they pay.
 *
 * Global admins only, reason required — the state log is the only record of
 * why an org that had left is back, and `grace` hands real access to someone
 * who has not paid yet.
 */
export async function reviveMembershipToGrace(
  orgId: string,
  reason: string
): Promise<{
  success: boolean;
  error?: string;
  invoiceUrl?: string;
  invoiceId?: string;
  /** In grace now. Set on a failure too, when only the billing half failed. */
  movedToGrace?: boolean;
  /** Why the billing half failed, without the advice `error` carries. */
  invoiceError?: string;
}> {
  const auth = await requireAuthenticated();
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const { ctx } = auth;
  if (!isGlobalAdmin(ctx.globalRole)) {
    return { success: false, error: "Only a global admin can revive a membership" };
  }

  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    return { success: false, error: "A reason is required" };
  }

  const db = createAdminClient();

  const { data: org, error: orgErr } = await db
    .from("organizations")
    .select("id, name, type, fte, membership_status, membership_expires_at, archived_at")
    .eq("id", orgId)
    .single();

  if (orgErr || !org) {
    return { success: false, error: "Organization not found" };
  }

  // `grace` is accepted as well as `canceled`, so this is re-runnable. The
  // first version only moved the org and left billing to the Renew Now card —
  // which turned out to be unreachable afterwards. That card needs
  // `renewalWindowOpen || !isOrgAccessActive(status)`, and once an org sits in
  // grace BOTH are false outside the 30-day reminder window: grace counts as
  // access-active, and an org with no expiry counts down to the next shared
  // cycle start, ~11 months out. So reviving hid the only button that could
  // bill them. Orgs stranded that way still need a way out, and re-clicking is
  // it — the billing step below is idempotent.
  // `approved` is a new partner admitted before their first invoice is paid
  // (Kivuto, 2026-11: signed in November, paying in January). Same move, same
  // state: in, not yet paid. The invoice the approval already sent is the one
  // they owe, and issueRenewalInvoice below reuses it rather than raising a
  // second; the grace job then waits for its due date before locking.
  if (
    org.membership_status !== "canceled" &&
    org.membership_status !== "grace" &&
    org.membership_status !== "approved"
  ) {
    return {
      success: false,
      error: `Only a canceled, lapsed or newly approved organization can be put into grace. This one is "${org.membership_status}".`,
    };
  }

  // Coverage still in force is reviveMembership's case, not this one. Starting
  // a grace clock on a member who has already paid through a future date would
  // put them on a countdown to `locked` that their own money should have
  // prevented.
  const todayISO = new Date().toISOString().split("T")[0];
  const expiresAt = org.membership_expires_at?.split("T")[0] ?? null;
  if (expiresAt && expiresAt >= todayISO) {
    return {
      success: false,
      error:
        "This organization still has paid coverage, so it should be restored to active rather than put into grace.",
    };
  }

  // A member's dues are priced on its Student FTE, and with none the pricing
  // policy falls back to the highest tier without saying so. VIU (2026-12-08)
  // was revived with a blank FTE and billed $1,000 instead of $735. Approval
  // and merge already refuse this (approveApplication, mergeOutcome); this is
  // the same rule. An invoice already open is reused, not re-priced, so it
  // passes. Before the un-archive and the move, so a refusal writes nothing.
  if (org.type === ORG_TYPE.member && org.fte == null) {
    let openInvoice: OpenDuesInvoice | null;
    try {
      openInvoice = await findOpenDuesInvoice(db, orgId);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : "Could not check open invoices" };
    }
    if (!openInvoice) {
      return {
        success: false,
        error: `${org.name} has no Student FTE on file, so it would be billed at the highest tier. Add its FTE on its organization page, then revive.`,
      };
    }
  }

  // An org on its way back is not archived. Left set, it is billed while hidden
  // from the renewals directory and the active listings, so nobody can see it
  // owes or retry the invoice. Payment clears it too (activateMembershipRenewal),
  // but that is after the point someone needs to find it. Before the move, so a
  // failure here leaves nothing half done.
  if (org.archived_at) {
    const { error: unarchiveErr } = await db
      .from("organizations")
      .update({ archived_at: null, updated_at: new Date().toISOString() })
      .eq("id", orgId);
    if (unarchiveErr) {
      return { success: false, error: `Could not un-archive ${org.name}: ${unarchiveErr.message}` };
    }
    await logAuditEventSafe({
      action: "organization_unarchived",
      entityType: "organization",
      entityId: orgId,
      actorId: ctx.userId,
      details: { name: org.name, reason: trimmedReason, archived_at: org.archived_at },
    });
  }

  // Move them first. It is the cheap, reversible half, and an invoice raised
  // against a still-`canceled` org would be the misleading order.
  if (org.membership_status === "canceled" || org.membership_status === "approved") {
    const transitionResult = await transitionMembershipState(
      orgId,
      "grace",
      "admin",
      ctx.userId,
      trimmedReason,
      { revived_from: org.membership_status, had_coverage_through: expiresAt }
    );

    if (!transitionResult.success) {
      return { success: false, error: transitionResult.error };
    }
  }

  // Then bill them. Reviving without an invoice is the state that stranded
  // Mohawk College and Saint Mary's: in grace, on a 30-day clock to `locked`,
  // with nothing asking them for money and no screen able to. The reminder
  // cron cannot rescue them either — it reads only `active`/`reactivated`
  // orgs (lib/renewal/jobs.ts), so a grace org is never swept up.
  const invoiceResult = await issueRenewalInvoice({
    db,
    orgId,
    currentExpiresAt: org.membership_expires_at ?? null,
    actorId: ctx.userId,
    reason: trimmedReason,
  });

  if (!invoiceResult.success) {
    // The move already happened and is correct on its own. Say so, rather than
    // implying nothing ran — otherwise the next click looks like a retry of
    // something that never started.
    return {
      success: false,
      movedToGrace: true,
      invoiceError: invoiceResult.error ?? "unknown error",
      error: `Moved to grace, but the invoice failed: ${invoiceResult.error ?? "unknown error"}. Click again to retry billing.`,
    };
  }

  return {
    success: true,
    movedToGrace: true,
    invoiceUrl: invoiceResult.invoiceUrl,
    invoiceId: invoiceResult.invoiceId,
  };
}

type OpenDuesInvoice = { id: string; stripe_invoice_id: string | null; status: string };

/**
 * The org's open invoice that bills its dues, newest first: one that buys a
 * coverage period, or a conference invoice whose order carries the dues as its
 * own line (Kivuto, 2026-11). The same two kinds owedDuesDueDate reads.
 *
 * Never any other open invoice. A booth, or the tax left over from an August
 * correction, is not a renewal: returned here, it would be what the org is
 * shown to pay, and its dues would never be billed.
 *
 * Throws when it can't read: "could not read" is not "nothing owing", and
 * carrying on would raise a second dues invoice.
 *
 * Not exported, so it is not a server action.
 */
async function findOpenDuesInvoice(
  db: ReturnType<typeof createAdminClient>,
  orgId: string
): Promise<OpenDuesInvoice | null> {
  const open = ["draft", "invoiced", "pending_settlement"];
  const { data: dues, error: duesError } = await db
    .from("invoices")
    .select("id, stripe_invoice_id, status")
    .eq("organization_id", orgId)
    .in("status", open)
    .not("billing_period_end", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (duesError) throw new Error(`Could not check open invoices: ${duesError.message}`);
  if (dues) return dues;

  const { data: combined, error: combinedError } = await db
    .from("conference_orders")
    .select(
      "invoice:invoices!inner(id, stripe_invoice_id, status), items:conference_order_items!inner(offer:conference_entities!inner(kind))"
    )
    .eq("organization_id", orgId)
    .in("invoice.status", open)
    .eq("items.offer.kind", "membership_renewal")
    .order("created_at", { ascending: false })
    .limit(1);
  if (combinedError) throw new Error(`Could not check open conference invoices: ${combinedError.message}`);
  return ((combined ?? []) as unknown as Array<{ invoice: OpenDuesInvoice | null }>)[0]?.invoice ?? null;
}

/**
 * Raise, finalize and send this organization's renewal invoice, and record the
 * `invoice_generated` event against the cycle it covers.
 *
 * The same path the renewal cron and Renew Now use (createProgramInvoice plus
 * computeNewExpiresAt's cycle-anchored period), so the amount and the coverage
 * dates are identical however the invoice was triggered.
 *
 * Idempotent: an unpaid invoice already on the org is reused rather than
 * duplicated, so re-clicking Revive after a partial failure finishes the job
 * instead of double-billing.
 *
 * Not exported, so it is not a server action.
 */
async function issueRenewalInvoice(params: {
  db: ReturnType<typeof createAdminClient>;
  orgId: string;
  currentExpiresAt: string | null;
  actorId: string | null;
  reason: string;
}): Promise<{ success: boolean; error?: string; invoiceUrl?: string; invoiceId?: string }> {
  const { db, orgId, currentExpiresAt, actorId, reason } = params;

  try {
    const existingInvoice = await findOpenDuesInvoice(db, orgId);

    let stripeInvoiceId: string | null;
    let invoiceId: string;

    if (existingInvoice) {
      invoiceId = existingInvoice.id;
      stripeInvoiceId = existingInvoice.stripe_invoice_id;
      if (existingInvoice.status === "draft" && stripeInvoiceId) {
        await finalizeAndSendInvoice(existingInvoice.id);
      }
    } else {
      const { billingPeriodStart, billingPeriodEnd } =
        await computeNewExpiresAt(currentExpiresAt);

      const invoice = await createProgramInvoice(orgId, {
        billingPeriodStart,
        billingPeriodEnd,
        policySetId: (await getActivePolicySet())?.id,
      });

      await finalizeAndSendInvoice(invoice.id);
      invoiceId = invoice.id;
      stripeInvoiceId = invoice.stripe_invoice_id;

      await db.from("renewal_events").insert({
        organization_id: orgId,
        renewal_year: new Date(billingPeriodEnd).getFullYear(),
        event_type: "invoice_generated" as const,
        invoice_id: invoice.id,
        metadata: JSON.parse(
          JSON.stringify({
            billing_period_start: billingPeriodStart,
            billing_period_end: billingPeriodEnd,
            triggered_by: "admin_revive",
            actor_id: actorId,
            reason,
          })
        ) as Json,
      });
    }

    if (!stripeInvoiceId) {
      return { success: false, error: "Invoice created but not linked to Stripe" };
    }

    const stripeInvoice = await stripe.invoices.retrieve(stripeInvoiceId);
    return { success: true, invoiceId, invoiceUrl: stripeInvoice.hosted_invoice_url ?? undefined };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Unknown error" };
  }
}

// ─────────────────────────────────────────────────────────────────
// Renew Now (self-serve, on demand)
// ─────────────────────────────────────────────────────────────────

/**
 * Lets an org admin (or global admin) trigger their own renewal invoice
 * immediately, instead of waiting for the reminder cron's 30-day mark or
 * getting swept into it as a side effect of an unrelated purchase (e.g. the
 * conference-commerce membership-gate bundle). Reuses the exact same
 * invoice-generation path the cron uses (createProgramInvoice +
 * computeNewExpiresAt's cycle-anchored billing period), so the amount and
 * coverage dates are identical whichever path
 * triggers it — only the timing differs.
 *
 * Idempotent: if an unpaid dues invoice already exists for this org, returns
 * its existing Stripe hosted URL instead of generating a duplicate. An org
 * whose paid coverage isn't up for renewal yet is told so, and not billed.
 */
export async function renewMembershipNow(
  orgId: string
): Promise<{ success: boolean; error?: string; invoiceUrl?: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const { ctx } = auth;
  if (!isGlobalAdmin(ctx.globalRole) && !canManageOrganization(ctx, orgId)) {
    return { success: false, error: "Not authorized for this organization" };
  }

  const db = createAdminClient();

  const { data: org, error: orgErr } = await db
    .from("organizations")
    .select("id, name, type, membership_status, membership_expires_at")
    .eq("id", orgId)
    .single();

  if (orgErr || !org) {
    return { success: false, error: "Organization not found" };
  }

  // "locked" is now self-serve reactivation too — computeNewExpiresAt's
  // isLateJoin path already prices a lapsed org's catch-up correctly (see
  // lib/membership/renewal-activation.ts), and the Stripe webhook already
  // flips locked → reactivated on payment. "canceled" stays excluded — it's
  // a deliberate opt-out (optOutOfRenewal voids/refunds invoices) with no
  // reversal path in the state machine (ALLOWED_TRANSITIONS.canceled = []).
  const renewableStatuses = ["active", "reactivated", "grace", "locked"];
  if (!renewableStatuses.includes(org.membership_status ?? "")) {
    return {
      success: false,
      error: `Cannot renew from status "${org.membership_status}". Contact an administrator.`,
    };
  }

  // Paid up: nothing to renew yet. The org page hides the button on this same
  // rule, but a tab left open from before they paid still has it. NSCC paid
  // their reactivation on 2026-11-06, clicked again in the first tab two
  // minutes later, and was billed for 2027-28.
  if (
    org.membership_expires_at &&
    !isRenewalWindowOpen(org.membership_expires_at, await getRenewalConfig())
  ) {
    return {
      success: false,
      error: `Your membership is paid through ${formatMemberFacingDate(org.membership_expires_at)}. There's nothing to renew yet.`,
    };
  }

  // A membership-renewal cart line added by the conference-commerce
  // bundle (lib/actions/conference-commerce.ts's membership gate) is a
  // completely separate billing artifact from `invoices` — it only becomes
  // a charge at conference checkout, via conference_orders, not this table.
  // Generating a fresh invoice here while one of those is still sitting in
  // an active cart would double-bill the same coverage period, so check for
  // that first.
  const { data: pendingCartRenewal } = await db
    .from("cart_items")
    .select("id, offer:conference_entities!cart_items_offer_entity_id_fkey(kind)")
    .eq("organization_id", orgId)
    .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`);
  const hasPendingCartRenewal = (pendingCartRenewal ?? []).some((item) => {
    const offer = Array.isArray(item.offer) ? item.offer[0] : item.offer;
    return offer?.kind === "membership_renewal";
  });
  if (hasPendingCartRenewal) {
    return {
      success: false,
      error:
        "This organization already has a membership renewal in an active conference cart — complete that checkout instead of starting a second one.",
    };
  }

  // Reuse an existing unpaid invoice rather than generating a duplicate —
  // an org that clicks "Renew Now" twice, or that already has a
  // cron-generated invoice waiting, should land on the same invoice both
  // times.
  let existingInvoice: OpenDuesInvoice | null;
  try {
    existingInvoice = await findOpenDuesInvoice(db, orgId);
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : "Could not check open invoices." };
  }

  let stripeInvoiceId: string | null;

  if (existingInvoice) {
    stripeInvoiceId = existingInvoice.stripe_invoice_id;
    if (existingInvoice.status === "draft" && stripeInvoiceId) {
      await finalizeAndSendInvoice(existingInvoice.id);
    }
  } else {
    const { billingPeriodStart, billingPeriodEnd } = await computeNewExpiresAt(
      org.membership_expires_at ?? null
    );

    const invoice = await createProgramInvoice(orgId, {
      billingPeriodStart,
      billingPeriodEnd,
      policySetId: (await getActivePolicySet())?.id,
    });

    await finalizeAndSendInvoice(invoice.id);
    stripeInvoiceId = invoice.stripe_invoice_id;

    await db.from("renewal_events").insert({
      organization_id: orgId,
      renewal_year: new Date(billingPeriodEnd).getFullYear(),
      event_type: "invoice_generated" as const,
      invoice_id: invoice.id,
      metadata: JSON.parse(
        JSON.stringify({
          billing_period_start: billingPeriodStart,
          billing_period_end: billingPeriodEnd,
          triggered_by: "org_admin_self_serve",
          actor_id: ctx.userId,
        })
      ) as Json,
    });
  }

  if (!stripeInvoiceId) {
    return { success: false, error: "Invoice created but not linked to Stripe — contact an administrator." };
  }

  const stripeInvoice = await stripe.invoices.retrieve(stripeInvoiceId);
  return { success: true, invoiceUrl: stripeInvoice.hosted_invoice_url ?? undefined };
}

/**
 * The /org/billing Pay button. Puts the admin who clicked on the org's Stripe
 * customer, records who it was, and returns Stripe's own pay link to send them
 * to. Every admin gets the invoice email; whoever clicks through here is the
 * one paying, so Stripe's receipt goes to them.
 *
 * A POST (server action), never a GET link: Safe Links pre-clicks every URL
 * in an email, and a GET that moved the customer would hand the receipt to
 * whichever admin's mail scanner ran last.
 */
export async function openInvoicePayment(
  invoiceId: string
): Promise<{ success: true; url: string } | { success: false; error: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  const { ctx } = auth;

  const db = createAdminClient();
  const { data: invoice } = await db
    .from("invoices")
    .select("id, organization_id, status, stripe_invoice_id, hosted_invoice_url")
    .eq("id", invoiceId)
    .maybeSingle();
  if (!invoice?.organization_id) return { success: false, error: "Invoice not found" };
  if (!isGlobalAdmin(ctx.globalRole) && !canManageOrganization(ctx, invoice.organization_id)) {
    return { success: false, error: "Not authorized for this organization" };
  }
  if (invoice.status !== "invoiced" || !invoice.stripe_invoice_id) {
    return { success: false, error: "This invoice is not open for payment." };
  }

  // The link exactly as Stripe issued it; invoices finalized before the URL
  // was captured are read from Stripe.
  let url = invoice.hosted_invoice_url;
  if (!url) url = (await stripe.invoices.retrieve(invoice.stripe_invoice_id)).hosted_invoice_url ?? null;
  if (!url) return { success: false, error: "Stripe has no payment page for this invoice." };

  if (ctx.userEmail) await setInvoicePayer(invoice.id, ctx.userEmail);

  await logAuditEventSafe({
    action: "invoice_payment_opened",
    entityType: "invoice",
    entityId: invoice.id,
    actorId: ctx.userId,
    details: { organization_id: invoice.organization_id, payer_email: ctx.userEmail },
  });

  return { success: true, url };
}

// ─────────────────────────────────────────────────────────────────
// Archive an organization
// ─────────────────────────────────────────────────────────────────

/**
 * Take an organization out of the working set: it leaves the directories, the
 * renewal reminders and the charge run, all of which already skip archived
 * organizations.
 *
 * Until this existed the only way to archive was to edit `organizations`
 * directly. 39 were done that way, with no record of who or why, and the edit
 * left the membership exactly as it was. Momentec (archived 2026-08-04) stayed
 * `active` with a $600 invoice open for three months.
 *
 * So archiving here also ends the membership, through the state machine, which
 * writes its own log row and removes Circle access. Two things it refuses
 * rather than decide for you:
 *
 *   - Anything still owing. Voiding an invoice is a decision about money, and
 *     archiving around one is how an archived organization kept being asked to
 *     pay. Void or settle it first.
 *   - Paid coverage still running. They have paid for the time; archiving
 *     would cancel a membership their money is holding open.
 *
 * Global admins only, reason required: the audit row is the point.
 *
 * `keepAsProspect`: someone who left is someone to win back. Instead of being
 * hidden, a member or partner becomes a prospective one, which is the whole of
 * what the Prospects call list reads (lib/renewal/call-list.ts), so it arrives
 * there with its admin, its other people and its past call notes. Everything
 * else is the same: the same refusals, the membership still ends, and the type
 * alone keeps it out of billing, renewals and the directories. The reason is
 * written to its call history so whoever rings them knows why they left.
 */
export async function archiveOrganization(
  orgId: string,
  reason: string,
  opts: { keepAsProspect?: boolean } = {}
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) {
    return { success: false, error: auth.error };
  }

  const { ctx } = auth;
  if (!isGlobalAdmin(ctx.globalRole)) {
    return { success: false, error: "Only a global admin can archive an organization" };
  }

  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    return { success: false, error: "A reason is required" };
  }

  const db = createAdminClient();

  const { data: org, error: orgErr } = await db
    .from("organizations")
    .select("id, name, type, membership_status, membership_expires_at, archived_at")
    .eq("id", orgId)
    .single();

  if (orgErr || !org) {
    return { success: false, error: "Organization not found" };
  }

  if (org.archived_at) {
    return { success: false, error: `${org.name} is already archived.` };
  }

  const prospectType = !opts.keepAsProspect
    ? null
    : org.type === ORG_TYPE.member
      ? ORG_TYPE.prospectiveMember
      : org.type === ORG_TYPE.vendorPartner
        ? ORG_TYPE.prospectivePartner
        : null;
  if (opts.keepAsProspect && !prospectType) {
    return { success: false, error: "Only a member or a vendor partner can become a prospect." };
  }

  // An invoice in any of these is still asking the organization for money.
  const { data: openInvoices, error: invoiceErr } = await db
    .from("invoices")
    .select("id, total_cents")
    .eq("organization_id", orgId)
    .in("status", ["draft", "invoiced", "pending_settlement", "overdue", "failed"]);

  if (invoiceErr) {
    // "Could not read" is not "nothing owing". Refuse rather than archive blind.
    return { success: false, error: `Could not check their invoices: ${invoiceErr.message}` };
  }

  if (openInvoices && openInvoices.length > 0) {
    const cents = openInvoices.reduce((sum, i) => sum + (i.total_cents ?? 0), 0);
    const count = openInvoices.length === 1 ? "an open invoice" : `${openInvoices.length} open invoices`;
    return {
      success: false,
      error: `${org.name} has ${count} ($${(cents / 100).toFixed(2)}). Void or settle before archiving.`,
    };
  }

  const todayISO = new Date().toISOString().split("T")[0];
  const expiresAt = org.membership_expires_at?.split("T")[0] ?? null;
  const fromStatus = org.membership_status as string | null;
  // The statuses the state machine lets move straight to `canceled`.
  const willCancel = !!fromStatus && ["active", "grace", "reactivated"].includes(fromStatus);

  if (willCancel && expiresAt && expiresAt >= todayISO) {
    return {
      success: false,
      error: `${org.name} has paid coverage through ${expiresAt}. Archiving would cancel a membership they have paid for.`,
    };
  }

  if (willCancel) {
    const transitionResult = await transitionMembershipState(
      orgId,
      "canceled",
      "admin",
      ctx.userId,
      `Archived: ${trimmedReason}`,
      { archived: true }
    );
    if (!transitionResult.success) {
      return { success: false, error: transitionResult.error };
    }
  }

  const now = new Date().toISOString();
  const { error: archiveErr } = await db
    .from("organizations")
    .update(prospectType ? { type: prospectType, updated_at: now } : { archived_at: now, updated_at: now })
    .eq("id", orgId);

  if (archiveErr) {
    return { success: false, error: `Could not archive: ${archiveErr.message}` };
  }

  if (prospectType) {
    // Why they left, where the person making the call will read it.
    const window = await resolveBoardRenewalWindow(todayISO);
    const logged = await logRenewalContact({
      organizationId: orgId,
      renewalYear: window?.renewalYear ?? new Date().getUTCFullYear() + 1,
      contactedBy: ctx.userId,
      channel: "other",
      outcome: "other",
      note: `Former ${org.type === ORG_TYPE.member ? "member" : "partner"}, moved to prospects: ${trimmedReason}`,
    });
    if (!logged.success) console.warn("[archive] could not write the prospect note:", logged.error);
  }

  await logAuditEventSafe({
    action: prospectType ? "organization_made_prospect" : "organization_archived",
    entityType: "organization",
    entityId: orgId,
    actorId: ctx.userId,
    details: {
      name: org.name,
      reason: trimmedReason,
      type_before: org.type,
      status_before: fromStatus,
      membership_canceled: willCancel,
    },
  });

  return { success: true };
}
