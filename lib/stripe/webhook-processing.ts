import Stripe from "stripe";
import { stripe } from "@/lib/stripe/client";
import { parseUTC } from "@/lib/utils";
import { transitionMembershipState } from "@/lib/membership/state-machine";
// Relative import: vitest has no @/ alias resolver for real (non-mocked)
// runtime imports — see project notes on the test setup.
import {
  activateMembershipRenewal,
  computeNewExpiresAt,
  settlePaidInvoiceMembership,
} from "../membership/renewal-activation";
import { createSponsorAgreementFromBoothPurchase } from "../sponsorship/booth-agreement";
import {
  createSponsorAgreementFromItemPurchase,
  itemYearRoundBenefits,
  settleSponsorAgreementsForRefund,
} from "../sponsorship/sponsorship-agreement";
import { mintRegistrationAttendeesFromOrder } from "../conference/registration-mint";
import {
  triggerConferenceRegistrationConfirmation,
  triggerConferencePaymentConfirmation,
  triggerProspectiveBoothPaymentConfirmation,
} from "../comms/conference-triggers";
import { enqueueQBExport, enqueueQBExportRefund } from "@/lib/quickbooks/export";
import {
  enqueueQBConferenceReceipt,
  enqueueQBConferenceRefund,
  enqueueQBMiscReceipt,
} from "@/lib/quickbooks/conference-export";
import { raiseAlertIfNotOpen } from "@/lib/ops/alerts";
import type { Json } from "@/lib/database.types";
import { createAdminClient } from "@/lib/supabase/admin";
import { createPersonOnAddress, peopleOnAddress } from "@/lib/identity/lifecycle";
import { loginSkipReason } from "@/lib/contacts/login-policy";
import { personOwedAgreements } from "@/lib/conference/legal-acceptance";
import { recordOwedAgreements } from "@/lib/conference/check-in-agreements";

export type AdminClient = ReturnType<typeof createAdminClient>;

export interface EventProcessingContext {
  conferenceOrderId: string | null;
}

export const HANDLED_STRIPE_WEBHOOK_EVENTS = new Set([
  "checkout.session.completed",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.voided",
  "charge.refunded",
]);

export function isHandledStripeWebhookEvent(type: string): boolean {
  return HANDLED_STRIPE_WEBHOOK_EVENTS.has(type);
}

/**
 * Extract a string field from the raw event object.
 * Newer Stripe API versions may move or remove certain fields from
 * typed interfaces while still including them in webhook payloads.
 */
function extractStringField(
  obj: Record<string, unknown>,
  field: string
): string | null {
  const val = obj[field];
  if (typeof val === "string") return val;
  if (val && typeof val === "object" && "id" in val) {
    return (val as { id: string }).id;
  }
  return null;
}

export function extractConferenceOrderIdFromStripeEvent(
  event: Stripe.Event
): string | null {
  const raw = event.data.object as unknown as Record<string, unknown>;

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    return session.metadata?.conference_order_id ?? null;
  }

  if (event.type === "charge.refunded") {
    if (raw.metadata && typeof raw.metadata === "object") {
      const value = (raw.metadata as Record<string, unknown>).conference_order_id;
      return typeof value === "string" ? value : null;
    }
  }

  return null;
}

export async function recordConferenceWebhookEvent(params: {
  db: AdminClient;
  event: Stripe.Event;
  conferenceOrderId: string | null;
  success: boolean;
  errorMessage?: string;
}) {
  const shouldRecord =
    params.conferenceOrderId !== null ||
    params.event.type === "checkout.session.completed" ||
    params.event.type === "charge.refunded";

  if (!shouldRecord) return;

  await params.db.from("conference_webhook_events").upsert({
    stripe_event_id: params.event.id,
    event_type: params.event.type,
    conference_order_id: params.conferenceOrderId,
    success: params.success,
    error_message: params.errorMessage ?? null,
    processed_at: new Date().toISOString(),
  });
}

export async function processStripeWebhookEvent(
  event: Stripe.Event,
  db: AdminClient
): Promise<EventProcessingContext> {
  const rawObject = event.data.object as unknown as Record<string, unknown>;

  switch (event.type) {
    case "checkout.session.completed":
      return handleCheckoutSessionCompleted(
        event.data.object as Stripe.Checkout.Session,
        rawObject,
        db
      );
    case "invoice.paid":
      await handleInvoicePaid(event.data.object as Stripe.Invoice, rawObject, db);
      return { conferenceOrderId: null };
    case "invoice.payment_failed":
      await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, db);
      return { conferenceOrderId: null };
    case "invoice.voided":
      await handleInvoiceVoided(event.data.object as Stripe.Invoice, db);
      return { conferenceOrderId: null };
    case "charge.refunded":
      return handleChargeRefunded(event.data.object as Stripe.Charge, db);
    default:
      return { conferenceOrderId: null };
  }
}

/**
 * An invoice voided in Stripe — usually from the dashboard, when someone
 * decides a bill should not be collected.
 *
 * Until this existed the void never reached us: `invoices.status` stayed
 * "invoiced" indefinitely, the renewal chase kept treating the org as owing,
 * and anything totalling receivables from that column over-counted. Found via
 * Shoes for Crews on 2026-08-24 — voided in Stripe weeks earlier, still showing
 * open here.
 *
 * Deliberately narrow:
 *  - It only ever moves an invoice INTO "voided", and only from a live status.
 *    A paid or refunded invoice is left alone; if Stripe reports a void against
 *    one of those, our record disagrees in a way a person should look at rather
 *    than have silently overwritten.
 *  - It does NOT touch membership status. Voiding a bill is not cancelling a
 *    membership — those are separate decisions, and `optOutOfRenewal()` is where
 *    the second one is made.
 *  - It suppresses reminders, because the whole point of voiding is to stop
 *    asking for the money.
 */
async function handleInvoiceVoided(stripeInvoice: Stripe.Invoice, db: AdminClient) {
  if (!stripeInvoice.id) return;

  const { data: localInvoice } = await db
    .from("invoices")
    .select("id, status, organization_id")
    .eq("stripe_invoice_id", stripeInvoice.id)
    .maybeSingle();

  if (!localInvoice) {
    console.info(`invoice.voided: no local invoice for ${stripeInvoice.id}`);
    return;
  }

  // Terminal money states win. A void arriving against a settled invoice is a
  // contradiction worth surfacing, not resolving by fiat.
  const settled = ["paid", "refunded_full", "refunded_partial"];
  if (settled.includes(localInvoice.status)) {
    console.warn(
      `invoice.voided: Stripe voided ${stripeInvoice.id} but local invoice ${localInvoice.id} is "${localInvoice.status}" — left unchanged`
    );
    return;
  }

  if (localInvoice.status === "voided") return;

  const now = new Date().toISOString();
  const { error } = await db
    .from("invoices")
    .update({
      status: "voided",
      reminder_suppressed_at: now,
      updated_at: now,
    })
    .eq("id", localInvoice.id);

  if (error) {
    console.error(`invoice.voided: failed to void local invoice ${localInvoice.id}: ${error.message}`);
    return;
  }

  console.info(
    `invoice.voided: local invoice ${localInvoice.id} (org ${localInvoice.organization_id}) marked voided from Stripe`
  );

  await settleVoidedInvoiceInQuickBooks(db, localInvoice.id);
}

/**
 * Invoices go to QuickBooks when they are issued, so a void can arrive after
 * QuickBooks already holds one. Not yet posted: the row is closed and nothing
 * is posted. Posted: the open invoice is left alone and the bookkeeper is told,
 * because voiding it in QuickBooks changes the period it was issued in, which
 * may already be filed, and whether to void it or credit it today is hers.
 */
async function settleVoidedInvoiceInQuickBooks(db: AdminClient, invoiceId: string) {
  const { data: row } = await db
    .from("qbo_export_queue")
    .select("id, status, qbo_invoice_id")
    .eq("invoice_id", invoiceId)
    .maybeSingle();
  if (!row) return;

  if (!row.qbo_invoice_id) {
    if (row.status !== "processing") {
      await db
        .from("qbo_export_queue")
        .update({
          status: "skipped",
          processed_at: new Date().toISOString(),
          next_retry_at: null,
          error_message: "Not posted: the invoice was voided before it reached QuickBooks.",
        })
        .eq("id", row.id);
    }
    // A row mid-post is caught by the worker's own voided check on its next
    // pass, or posts and is then reported below on a replay of this event.
    return;
  }

  await raiseAlertIfNotOpen({
    ruleKey: `qbo_invoice_voided_after_posting:${invoiceId}`,
    severity: "warning",
    message:
      `Invoice ${invoiceId} was voided in Stripe but is still open in QuickBooks ` +
      `(QuickBooks invoice ${row.qbo_invoice_id}). Void or credit it in QuickBooks.`,
    details: { invoiceId, qboInvoiceId: row.qbo_invoice_id },
  });
}

async function processEventTicketPurchase(
  session: Stripe.Checkout.Session,
  db: AdminClient
): Promise<void> {
  const { event_id, ticket_type_id, user_id } = session.metadata ?? {};
  if (!event_id || !ticket_type_id || !user_id) {
    console.error("[event-ticket webhook] missing metadata fields", session.metadata);
    return;
  }

  // Mark registration as paid
  const { data: updatedReg, error } = await db
    .from("event_registrations")
    .update({
      payment_status: "paid",
      stripe_session_id: session.id,
    })
    .eq("event_id", event_id)
    .eq("user_id", user_id)
    .select("id")
    .single();

  if (error) {
    throw new Error(`[event-ticket webhook] failed to mark registration paid: ${error.message}`);
  }

  if (updatedReg?.id) {
    await enqueueQBMiscReceipt("event_ticket", updatedReg.id);
  }

  // Send confirmation email + calendar invite — best effort
  void (async () => {
    try {
      const { data: event } = await db
        .from("events")
        .select("title, slug, starts_at, google_meet_link, google_event_id, is_virtual")
        .eq("id", event_id)
        .single() as { data: any };

      const { data: profile } = await db
        .from("profiles")
        .select("display_name")
        .eq("id", user_id)
        .maybeSingle();

      // Get email from auth (use admin API)
      const { data: userRecord } = await db.auth.admin.getUserById(user_id);
      const email = userRecord?.user?.email;
      if (!email || !event) return;

      const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "";

      // Google Calendar invite
      if (event.is_virtual && event.google_event_id) {
        const { addAttendeeToCalendarEvent } = await import("@/lib/google/calendar");
        addAttendeeToCalendarEvent(event.google_event_id, email).catch(() => {});
      }

      const { sendTransactional } = await import("@/lib/comms/send");
      await sendTransactional({
        templateKey: "event_registration_confirmation",
        to: email,
        variables: {
          registrant_name: profile?.display_name ?? "there",
          event_title: event.title,
          event_date: parseUTC(event.starts_at).toLocaleString("en-CA", {
            weekday: "long", year: "numeric", month: "long", day: "numeric",
            hour: "2-digit", minute: "2-digit", timeZoneName: "short",
          }),
          event_url: `${APP_URL}/events/${event.slug}`,
          meet_link_block: event.google_meet_link
            ? `<p style="margin:8px 0 0;font-size:13px;color:#374151;">🎥 <strong>Google Meet:</strong> <a href="${event.google_meet_link}" style="color:#EE2A2E;">${event.google_meet_link}</a></p>`
            : "",
        },
      });
    } catch (e) {
      console.error("[event-ticket webhook] post-payment notifications failed:", e);
    }
  })();
}

async function processEventTicketBulkPurchase(
  session: Stripe.Checkout.Session,
  db: AdminClient
): Promise<void> {
  // Find all pending registrations pre-created for this session
  const { data: regs, error } = await db
    .from("event_registrations")
    .select("id, user_id, event_id")
    .eq("stripe_session_id", session.id)
    .eq("payment_status", "pending");

  if (error || !regs?.length) {
    console.error("[event-ticket-bulk webhook] no pending registrations found for session", session.id);
    return;
  }

  // Activate all pending registrations
  await db
    .from("event_registrations")
    .update({ payment_status: "paid" })
    .eq("stripe_session_id", session.id)
    .eq("payment_status", "pending");

  await Promise.all(regs.map((reg) => enqueueQBMiscReceipt("event_ticket", reg.id)));

  const eventId = regs[0].event_id;
  const { data: event } = await db
    .from("events")
    .select("title, slug, starts_at, google_meet_link, google_event_id, is_virtual")
    .eq("id", eventId)
    .single() as { data: any };

  if (!event) return;

  const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "";

  // Fire calendar invite + confirmation email for each member — best effort
  void Promise.all(
    regs.map(async (reg) => {
      try {
        const { data: userRecord } = await db.auth.admin.getUserById(reg.user_id);
        const email = userRecord?.user?.email;
        if (!email) return;

        if (event.is_virtual && event.google_event_id) {
          const { addAttendeeToCalendarEvent } = await import("@/lib/google/calendar");
          addAttendeeToCalendarEvent(event.google_event_id, email).catch(() => {});
        }

        const { data: profile } = await db
          .from("profiles")
          .select("display_name")
          .eq("id", reg.user_id)
          .maybeSingle();

        const { sendTransactional } = await import("@/lib/comms/send");
        await sendTransactional({
          templateKey: "event_registration_confirmation",
          to: email,
          variables: {
            registrant_name: profile?.display_name ?? "there",
            event_title: event.title,
            event_date: parseUTC(event.starts_at).toLocaleString("en-CA", {
              weekday: "long", year: "numeric", month: "long", day: "numeric",
              hour: "2-digit", minute: "2-digit", timeZoneName: "short",
            }),
            event_url: `${APP_URL}/events/${event.slug}`,
            meet_link_block: event.google_meet_link
              ? `<p style="margin:8px 0 0;font-size:13px;color:#374151;">🎥 <strong>Google Meet:</strong> <a href="${event.google_meet_link}" style="color:#EE2A2E;">${event.google_meet_link}</a></p>`
              : "",
          },
        });
      } catch (e) {
        console.error("[event-ticket-bulk webhook] notification failed for user", reg.user_id, e);
      }
    })
  );
}

/**
 * The contact tags a day-pass buyer's record is created with: where they came
 * from, not a non-member tag (those refuse a login, see loginSkipReason).
 */
const DAY_PASS_CONTACT_TYPE = ["conference"];

/**
 * A non-member Day Pass buyer has no org or person record yet — mint one
 * directly instead of routing through a review step (unlike a booth, a day
 * pass doesn't make them a CSC member, so there's nothing for the board to
 * approve). Errors are logged, not thrown: the payment already succeeded and
 * the pending row stays "paid" so an admin can reconcile manually if minting
 * fails partway.
 *
 * Since 2026-11 (the NISPA Wednesday rate) the buyer also becomes a real
 * attendee rather than a name on a seat: a contact, the agreements they ticked
 * recorded as acceptances, a login for /me and a Circle account. Their school
 * still does not become a member. Every step after the seat is best-effort, so
 * a failure there never costs them the seat they paid for.
 */
export async function mintProspectiveRegistration(
  db: AdminClient,
  row: {
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    organization_name: string;
    job_title: string | null;
    phone: string | null;
    dietary_restrictions: string | null;
    conference_id: string;
    offer_entity_id: string;
    amount_cents: number;
    accepted_document_types?: string[] | null;
  }
): Promise<void> {
  const attendeeName = `${row.first_name} ${row.last_name}`.trim();

  // ── Their school or store: what the badge prints ─────────────────────────
  // A second buyer who types the same name joins the organisation the first
  // one made, rather than a "-<timestamp>" copy, so two people from one school
  // are colleagues on one record. Only ever another Non-Member organisation:
  // borrowing a member's or partner's record would hand the buyer its access.
  const slugBase = row.organization_name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const { data: existingSlug } = await db.from("organizations").select("id, type").eq("slug", slugBase).maybeSingle();

  let orgId: string;
  if (existingSlug && existingSlug.type === "Non-Member") {
    orgId = existingSlug.id;
  } else {
    const slug = existingSlug ? `${slugBase}-${Date.now()}` : slugBase;
    orgId = crypto.randomUUID();
    const { error: orgError } = await db.from("organizations").insert({
      id: orgId,
      name: row.organization_name,
      slug,
      type: "Non-Member",
      email: row.email,
      phone: row.phone,
      tenant_id: "29300837-1d49-45b4-bd09-1c4525c409d1",
      updated_at: new Date().toISOString(),
    });
    if (orgError) {
      console.error(`mintProspectiveRegistration: failed to create org for payment ${row.id}: ${orgError.message}`);
      return;
    }
  }

  // ── The person: what agreements, the badge check, login and Circle hang off ─
  // ⛔ Stephen's shared-address rules (peopleOnAddress), as at the desk and in
  // the cart: the same name on the address is that person. Anyone else gets a
  // record of their own and NO login or Circle account, because those belong
  // to whoever already holds the address. createPersonOnAddress never matches
  // by email, so two people on info@school.ca can never become one.
  let contactId: string | null = null;
  let mayHoldAccess = false;
  const onAddress = await peopleOnAddress(db, orgId, row.email, attendeeName);
  if ("error" in onAddress) {
    console.error(`mintProspectiveRegistration: could not check the address for payment ${row.id}: ${onAddress.error}`);
  } else if (onAddress.sameName) {
    contactId = onAddress.sameName.contactId;
    mayHoldAccess = true;
  } else {
    const created = await createPersonOnAddress({
      organizationId: orgId,
      name: attendeeName,
      email: row.email,
      title: row.job_title,
      phone: row.phone,
      contactType: DAY_PASS_CONTACT_TYPE,
    });
    if (!created.personId) {
      console.error(`mintProspectiveRegistration: failed to create contact for payment ${row.id}: ${created.error}`);
    }
    contactId = created.personId;
    mayHoldAccess = onAddress.others.length === 0 && created.addressIsNew;
  }

  /*
    ⛔ The same person buying a second day is ONE attendee. Every checkout
    used to insert a fresh row, which nothing could catch before contact_id was
    written: a NISPA Wednesday buyer adding Thursday on the public page (the
    only place a non-member can, see MyConferenceSection) would get two rows,
    two badges and two lines at the desk. In practice only a contact matched by
    name (peopleOnAddress) can already be here.
  */
  const { data: existingPerson } = contactId
    ? await db
        .from("conference_people")
        .select("id")
        .eq("conference_id", row.conference_id)
        .eq("contact_id", contactId)
        .neq("assignment_status", "canceled")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle()
    : { data: null };

  const { data: person, error: personError } = existingPerson
    ? { data: existingPerson as { id: string }, error: null }
    : await db
        .from("conference_people")
        .insert({
          conference_id: row.conference_id,
          organization_id: orgId,
          // Both point at contacts; contact_id is the one with a foreign key (see
          // loadSeatHoldings), canonical_person_id is what agreements read.
          contact_id: contactId,
          canonical_person_id: contactId,
          person_kind: "delegate",
          source_type: "manual",
          source_id: crypto.randomUUID(),
          display_name: attendeeName,
          contact_email: row.email,
          mobile_phone: row.phone,
          role_title: row.job_title,
          dietary_restrictions: row.dietary_restrictions,
          assignment_status: "assigned",
          assigned_at: new Date().toISOString(),
          admin_notes: "Self-registered via public non-member Day Pass checkout.",
        })
        .select("id")
        .single();
  if (personError || !person) {
    console.error(`mintProspectiveRegistration: failed to create person for payment ${row.id}: ${personError?.message}`);
    return;
  }

  const { data: purchaseId, error: mintError } = await db.rpc("mint_prospective_registration_purchase", {
    p_conference_id: row.conference_id,
    p_organization_id: orgId,
    p_registration_entity_id: row.offer_entity_id,
    p_price_cents: row.amount_cents,
    p_buyer: row.email,
  });
  if (mintError || !purchaseId) {
    console.error(`mintProspectiveRegistration: mint failed for payment ${row.id}: ${mintError?.message}`);
    return;
  }

  // Solo registrant holds every seat their own purchase created.
  const { data: balances } = await db.from("entity_balances").select("id").eq("purchase_id", purchaseId);
  const balanceIds = (balances ?? []).map((b) => b.id);
  if (balanceIds.length > 0) {
    await db.from("entity_balance_seats").update({ holder_person_id: person.id }).in("balance_id", balanceIds);
  }

  await db
    .from("prospective_registration_payments")
    .update({
      organization_id: orgId,
      conference_person_id: person.id,
      status: "minted",
      minted_at: new Date().toISOString(),
    })
    .eq("id", row.id);

  if (contactId) {
    // Login FIRST: an acceptance is stamped with the attendee row's login, and
    // /me's checklist and agreement checks count acceptances by login only.
    // Recorded before the login exists, the desk would count them and /me
    // would ask again.
    if (mayHoldAccess) await giveDayPassLogin(db, row, { orgId, contactId, personId: person.id });
    await recordCheckoutAgreements(db, row, person.id);
  }

  const { data: offer } = await db
    .from("conference_entities")
    .select("name")
    .eq("id", row.offer_entity_id)
    .maybeSingle();

  await triggerConferenceRegistrationConfirmation({
    db,
    conferenceId: row.conference_id,
    personId: person.id,
    attendeeName: `${row.first_name} ${row.last_name}`.trim(),
    attendeeEmail: row.email,
    orgName: row.organization_name,
    registrationRole: offer?.name ?? "Delegate",
  });
}

/**
 * The agreements a day-pass buyer ticked at checkout, recorded as acceptances
 * so the desk, /me and the reminders count them. Until 2026-11 they were only
 * a list on the payment row: the desk asked again, then could not record the
 * answer for someone with no contact. Only what they still owe AND ticked is
 * recorded, through the same writer the desk and self check-in use.
 */
async function recordCheckoutAgreements(
  db: AdminClient,
  row: { id: string; conference_id: string; accepted_document_types?: string[] | null },
  personId: string
): Promise<void> {
  try {
    const ticked = new Set(row.accepted_document_types ?? []);
    if (ticked.size === 0) return;
    const owed = await personOwedAgreements(db, row.conference_id, personId);
    const versionIds = owed.filter((o) => ticked.has(o.documentType)).map((o) => o.versionId);
    if (versionIds.length === 0) return;
    const recorded = await recordOwedAgreements({
      conferenceId: row.conference_id,
      personId,
      versionIds,
      via: "self",
      recordedBy: null,
    });
    if (!recorded.success) {
      console.error(`mintProspectiveRegistration: agreements not recorded for payment ${row.id}: ${recorded.error}`);
    }
  } catch (e) {
    console.error(`mintProspectiveRegistration: agreements threw for payment ${row.id}:`, e);
  }
}

/**
 * A login and a Circle account for a day-pass buyer. The seat they just paid
 * for stands in for a membership (loginSkipReason's conferenceAttendee).
 *
 * The account is made silently: the registration confirmation is the way in,
 * its "View My Conference" button lands on sign-in, which emails a code. No
 * "added to <org> as a member" email, which would tell a non-member they are
 * one. provisionOrgLogin queues the Circle account; a Non-Member organisation
 * joins no access group (circleAccessGroupForOrgType) and the conference-pass
 * rule adds the conference space on its next run.
 */
async function giveDayPassLogin(
  db: AdminClient,
  row: { id: string; email: string; first_name: string; last_name: string },
  ids: { orgId: string; contactId: string; personId: string }
): Promise<void> {
  try {
    const skip = loginSkipReason({ email: row.email, contactType: DAY_PASS_CONTACT_TYPE, conferenceAttendee: true });
    if (skip) return;
    // Loaded here, not at the top: org-login pulls in the email client, which
    // needs its API key the moment the module loads, and every test that
    // imports this file would then need one too.
    const { provisionOrgLogin } = await import("@/lib/identity/org-login");
    const login = await provisionOrgLogin({
      orgId: ids.orgId,
      email: row.email,
      role: "member",
      syncIdentity: false,
      personId: ids.contactId,
      newAccount: "silent",
      announce: false,
      displayName: `${row.first_name} ${row.last_name}`.trim(),
    });
    if (!login.success && login.outcome !== "already_member") {
      console.error(`mintProspectiveRegistration: no login for payment ${row.id}: ${login.error}`);
      return;
    }
    // /me finds a person's conference by the login on their attendee row.
    const { data: contact } = await db.from("contacts").select("profile_id").eq("id", ids.contactId).maybeSingle();
    const userId = (contact?.profile_id as string | null | undefined) ?? null;
    if (userId) {
      await db.from("conference_people").update({ user_id: userId }).eq("id", ids.personId);
    }
  } catch (e) {
    console.error(`mintProspectiveRegistration: login threw for payment ${row.id}:`, e);
  }
}

/**
 * Everything that must happen when a conference order is PAID — whatever paid it.
 *
 * ⛔ Extracted so invoicing cannot become a SECOND fulfilment. Marking the order
 * paid, queueing the QuickBooks receipt, minting attendees onto seats and
 * advancing a bundled membership renewal are four writes that belong together
 * and in this order. A second copy drifts on the first change somebody makes to
 * one of them, and the symptom is an attendee holding no seat, or a receipt that
 * never reaches QuickBooks.
 *
 * ⚠️ `source` is for logs ONLY. The behaviour is identical either way on
 * purpose: a registration paid by card at the desk and one invoiced to the
 * organisation must produce the same seat, the same receipt and the same badge.
 * If they ever need to differ, that is a decision to make here rather than a
 * difference to discover in QuickBooks.
 */
export async function fulfilConferenceOrder(
  db: AdminClient,
  params: {
    orderId: string;
    conferenceId: string | null;
    orgId: string | null;
    userId?: string | null;
    checkoutSessionId?: string | null;
    paymentIntentId?: string | null;
    /** "no_charge": nothing to pay (the CANCOLL-funded registration on its own), so no Stripe object exists. */
    source: "checkout" | "invoice" | "no_charge";
  }
): Promise<void> {
  const orderId = params.orderId;
  const conferenceId = params.conferenceId;
  const orgId = params.orgId;
  const userId = params.userId ?? null;
  // Read the pre-payment status: a buyer can take longer than the 60-minute
  // pending window and still complete a real payment. The RPC revives such
  // an order rather than fulfilling it behind a 'canceled' status, but a
  // human should know it happened — whatever it holds may have been offered
  // to someone else during the gap.
  const { data: priorOrder } = await db
    .from("conference_orders")
    .select("status, expires_at, total_cents")
    .eq("id", orderId)
    .maybeSingle();

  const { error: conferenceOrderError } = await db.rpc("process_conference_order_paid", {
    p_order_id: orderId,
    // ⚠️ NULL when an invoice paid this, and the RPC handles that: it stores
    // `coalesce(p_checkout_session_id, existing.stripe_checkout_session_id)`.
    // The generated type says `string` because supabase-js does not model the
    // nullability of a `text` argument — the SQL has always accepted null.
    // ⛔ Putting the INVOICE id in this column instead would be a lie that
    // survives into reconciliation: a checkout session id that is not one.
    p_checkout_session_id: (params.checkoutSessionId ?? null) as unknown as string,
    p_payment_intent_id: params.paymentIntentId ?? undefined,
  });

  if (conferenceOrderError) {
    throw new Error(
      `Failed to mark conference order as paid (${orderId}): ${conferenceOrderError.message}`
    );
  }

  if (priorOrder?.status === "canceled") {
    await raiseAlertIfNotOpen({
      ruleKey: `conference_order_paid_after_expiry:${orderId}`,
      severity: "warning",
      message:
        `Conference order ${orderId} was paid after its checkout window expired ` +
        `(${priorOrder.expires_at}) and has been revived to paid. Confirm nothing it holds was resold in the gap.`,
      details: {
        orderId,
        expiresAt: priorOrder.expires_at,
        checkoutSessionId: params.checkoutSessionId ?? undefined,
      },
    });
  }

  // A $0 order took no money, so there is no sales receipt for QuickBooks to
  // record. The registration it carries is billed to its funder separately.
  if (priorOrder?.total_cents !== 0) {
    await enqueueQBConferenceReceipt(orderId);
  }





  if (conferenceId && orgId) {
    await mintRegistrationAttendeesFromOrder(db, orderId, conferenceId, orgId);
  }

  // If this order bundled a membership-renewal line, advance the org's
  // membership_expires_at through the same shared helper the invoice path
  // uses. Recomputed from the org's CURRENT expiry at payment time (not
  // whatever was true at checkout-session creation) since Stripe sessions
  // can take time to complete. Logged, not thrown, on failure — the
  // payment already succeeded and the order is already marked paid.
  if (orgId) {
    const { data: orderItems } = await db
      .from("conference_order_items")
      .select("unit_price_cents, offer:conference_entities!conference_order_items_offer_entity_id_fkey(id, name, kind, price_cents, attributes)")
      .eq("order_id", orderId)
      .not("offer_entity_id", "is", null);
    // unit_price_cents (not the catalog price_cents) is what was actually
    // charged — priceMembershipRenewalForOrg prices a renewal line at 0
    // when coverage was already satisfied by checkout time (e.g. someone
    // else at the org paid the outstanding invoice directly in the
    // meantime), so a $0 line here means there's nothing to activate.
    const hasMembershipLine = (orderItems ?? []).some((item) => {
      const offer = Array.isArray(item.offer) ? item.offer[0] : item.offer;
      return offer?.kind === "membership_renewal" && item.unit_price_cents > 0;
    });

    if (hasMembershipLine) {
      const [{ data: org }, { data: conference }] = await Promise.all([
        db.from("organizations").select("membership_expires_at").eq("id", orgId).single(),
        conferenceId
          ? db.from("conference_instances").select("end_date").eq("id", conferenceId).maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      // mustCoverThrough: a booth bought well ahead of a conference can
      // need more than one fiscal-year extension to actually reach it —
      // without this, the renewal wouldn't satisfy the gate that prompted it.
      const { billingPeriodStart, billingPeriodEnd } = await computeNewExpiresAt(
        org?.membership_expires_at ?? null,
        conference?.end_date ?? null
      );
      const result = await activateMembershipRenewal({
        organizationId: orgId,
        newExpiresAt: billingPeriodEnd,
        billingPeriodStart,
        triggeredBy: "conference_checkout",
        idempotencyKey: `conference_order:${orderId}`,
        invoiceId: null,
        metadata: { conference_order_id: orderId },
      });
      if (!result.success) {
        console.error(
          `${params.source}: membership renewal activation failed for order ${orderId}: ${result.error}`
        );
      }
    }

    // Each booth purchased at a sponsor tier's self-serve price (Bronze/
    // Connected) gets a draft sponsor agreement auto-created so it lands in
    // the admin sponsorship queue instead of relying on someone noticing
    // the sale. An order can contain more than one booth (an org can hold
    // multiple), so every booth line needs its own call, not just the first.
    // A booth that carries its own year-round benefits gets its agreement
    // below, live, like any item; the tier draft is only for booths without.
    const boothItems = (orderItems ?? [])
      .map((item) => (Array.isArray(item.offer) ? item.offer[0] : item.offer))
      .filter((offer) => offer?.kind === "booth")
      .filter((offer) => itemYearRoundBenefits(offer?.attributes as Record<string, unknown> | null).length === 0);
    for (const boothItem of boothItems) {
      if (boothItem?.id && boothItem.price_cents != null) {
        await createSponsorAgreementFromBoothPurchase({
          organizationId: orgId,
          boothEntityId: boothItem.id,
          boothEntityName: boothItem.name,
          boothPriceCents: boothItem.price_cents,
        });
      }
    }

    // Any paid line whose item carries year-round benefits (a sponsorship, a
    // booth with logos) is the buyer's agreement, live at once: the review
    // happened when the item was published. Its own failure must not undo a
    // payment already recorded, so it is raised for a person instead.
    const yearRoundItems = (orderItems ?? [])
      .map((item) => (Array.isArray(item.offer) ? item.offer[0] : item.offer))
      .filter((offer) => itemYearRoundBenefits(offer?.attributes as Record<string, unknown> | null).length > 0);
    for (const item of yearRoundItems) {
      if (!item?.id) continue;
      try {
        await createSponsorAgreementFromItemPurchase({
          organizationId: orgId,
          orderId,
          itemEntityId: item.id,
          itemName: item.name,
          attributes: (item.attributes as Record<string, unknown> | null) ?? null,
        });
      } catch (err) {
        await raiseAlertIfNotOpen({
          ruleKey: `sponsorship_agreement_failed:${orderId}:${item.id}`,
          severity: "critical",
          message: `${item.name} was paid for (order ${orderId}) but its year-round benefits could not be switched on: ${
            err instanceof Error ? err.message : String(err)
          }`,
          details: { organization_id: orgId, order_id: orderId, item_entity_id: item.id },
        });
      }
    }
  }

  // ⛔ Not for an invoice: its cart was emptied when it was issued
  // (createConferenceCheckout). Weeks later the same person may have a new
  // cart for this org, and this would delete it.
  if (conferenceId && orgId && userId && params.source !== "invoice") {
    const { error: cartClearError } = await db
      .from("cart_items")
      .delete()
      .eq("conference_id", conferenceId)
      .eq("organization_id", orgId)
      .eq("user_id", userId);

    if (cartClearError) {
      console.error(
        `Failed to clear cart after conference payment (order ${orderId}): ${cartClearError.message}`
      );
    }
  }

  if (conferenceId && orgId && userId) {
    await triggerConferencePaymentConfirmation({
      db,
      conferenceId,
      orderId: orderId,
      organizationId: orgId,
      userId,
    });
  }
}

async function handleCheckoutSessionCompleted(
  session: Stripe.Checkout.Session,
  raw: Record<string, unknown>,
  db: AdminClient
): Promise<EventProcessingContext> {
  // Route event ticket purchases to their own handlers
  if (session.metadata?.source === "event_ticket_bulk") {
    await processEventTicketBulkPurchase(session, db);
    return { conferenceOrderId: null };
  }
  if (session.metadata?.source === "event_ticket") {
    await processEventTicketPurchase(session, db);
    return { conferenceOrderId: null };
  }

  const conferenceOrderId = session.metadata?.conference_order_id ?? null;
  const checkoutKind = session.metadata?.checkout_kind ?? null;
  const paymentIntentId = extractStringField(raw, "payment_intent");

    if (checkoutKind === "conference" && conferenceOrderId) {
      await fulfilConferenceOrder(db, {
        orderId: conferenceOrderId,
        conferenceId: session.metadata?.conference_id ?? null,
        orgId: session.metadata?.organization_id ?? null,
        userId: session.metadata?.user_id ?? null,
        checkoutSessionId: session.id,
        paymentIntentId,
        source: "checkout",
      });
      return { conferenceOrderId };
    }

  // Prospective booth payment — no org/user exists yet (that's the whole
  // point of "pay first, apply second"). Just mark the holding record paid;
  // the actual booth mints later, at approveApplication() time, once an org
  // exists to own it (see lib/actions/applications.ts).
  if (checkoutKind === "prospective_booth") {
    const { data: boothPayment, error } = await db
      .from("prospective_booth_payments")
      .update({ status: "paid", paid_at: new Date().toISOString() })
      .eq("stripe_checkout_session_id", session.id)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (error) {
      console.error(`checkout.session.completed: failed to mark prospective booth payment paid (session ${session.id}): ${error.message}`);
    }
    if (boothPayment?.id) {
      await enqueueQBMiscReceipt("prospective_booth", boothPayment.id);
      await triggerProspectiveBoothPaymentConfirmation({
        db,
        paymentId: boothPayment.id,
        chargedCents: session.amount_total,
      });
    }
    return { conferenceOrderId: null };
  }

  // Prospective (non-member) Day Pass registration — no board approval
  // needed, so mint access immediately rather than waiting on a review step.
  if (checkoutKind === "prospective_registration") {
    const { data: row, error: markPaidError } = await db
      .from("prospective_registration_payments")
      .update({ status: "paid", paid_at: new Date().toISOString() })
      .eq("stripe_checkout_session_id", session.id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();
    if (markPaidError) {
      console.error(`checkout.session.completed: failed to mark prospective registration paid (session ${session.id}): ${markPaidError.message}`);
    }
    if (row) {
      await enqueueQBMiscReceipt("prospective_registration", row.id);
      await mintProspectiveRegistration(db, row);
    }
    return { conferenceOrderId: null };
  }

  const orgId = session.metadata?.org_id;
  if (!orgId) {
    console.warn("checkout.session.completed: no org_id in metadata");
    return { conferenceOrderId };
  }

  const stripeInvoiceId = extractStringField(raw, "invoice");

  if (stripeInvoiceId) {
    await db
      .from("invoices")
      .update({
        status: "paid",
        payment_source: "stripe",
        paid_at: new Date().toISOString(),
        stripe_payment_intent_id: paymentIntentId,
        updated_at: new Date().toISOString(),
      })
      .eq("stripe_invoice_id", stripeInvoiceId);
  }

  const { data: org } = await db
    .from("organizations")
    .select("membership_status")
    .eq("id", orgId)
    .single();

  if (org) {
    const status = org.membership_status as string;
    if (status === "approved" || status === "grace" || status === "locked") {
      const newStatus = status === "locked" ? "reactivated" : "active";
      await transitionMembershipState(
        orgId,
        newStatus as "active" | "reactivated",
        "stripe_webhook",
        null,
        "Payment received via checkout session"
      );
    }
  }

  return { conferenceOrderId: null };
}

async function handleInvoicePaid(
  stripeInvoice: Stripe.Invoice,
  raw: Record<string, unknown>,
  db: AdminClient
) {
  const metadataOrgId = stripeInvoice.metadata?.org_id;

  /**
   * ⛔ A conference order invoiced at the desk fulfils HERE, through exactly the
   * same function a card payment uses.
   *
   * Carolyn's sentence is "are you able to pay now, or would you like us to
   * invoice your company?" — and the answer must not change what the attendee
   * gets. Same seat, same receipt, same badge; only the payment instrument
   * differs. Routed by conference_orders.invoice_id, a column that has existed
   * since the schema was written and which nothing populated until now.
   *
   * ⚠️ Before the mint, not after: everything below this deals with membership
   * renewals and is unrelated, but an early return would skip it for an org that
   * had both. Fulfil the conference order and fall through.
   */
  /**
   * ⛔ Set when this invoice paid a CONFERENCE ORDER, which suppresses the
   * `invoices`-table QB export below. See the long note at that call site —
   * fulfilConferenceOrder already queues the conference sales receipt, and
   * posting both books the same money twice.
   */
  let fulfilledConferenceOrder = false;

  if (stripeInvoice.id) {
    const { data: invoiceRow } = await db
      .from("invoices")
      .select("id")
      .eq("stripe_invoice_id", stripeInvoice.id)
      .maybeSingle();
    if (invoiceRow) {
      const { data: order } = await db
        .from("conference_orders")
        .select("id, conference_id, organization_id, user_id, status")
        .eq("invoice_id", invoiceRow.id)
        .maybeSingle();
      if (order) {
        await fulfilConferenceOrder(db, {
          orderId: order.id as string,
          conferenceId: (order.conference_id as string | null) ?? null,
          orgId: (order.organization_id as string | null) ?? null,
          /**
           * ⛔ Without this triggerConferencePaymentConfirmation, gated on
           * `conferenceId && orgId && userId` inside fulfilConferenceOrder,
           * never fires — they pay and hear nothing. (The cart is not cleared
           * here: an invoice empties it when it is issued.) The card path
           * passes it from the Stripe session; here it comes off the order
           * row, which has had it all along.
           */
          userId: (order.user_id as string | null) ?? null,
          checkoutSessionId: null,
          paymentIntentId: extractStringField(raw, "payment_intent"),
          source: "invoice",
        });
        fulfilledConferenceOrder = true;
      }
    }
  }

  let updatedInvoice: {
    id: string;
    organization_id: string | null;
    billing_period_start: string | null;
    billing_period_end: string | null;
  } | null = null;

  if (stripeInvoice.id) {
    const chargeId = extractStringField(raw, "charge");
    const paymentIntentId = extractStringField(raw, "payment_intent");

    const { data } = await db
      .from("invoices")
      .update({
        status: "paid",
        payment_source: "stripe",
        paid_at: new Date().toISOString(),
        stripe_payment_intent_id: paymentIntentId,
        stripe_charge_id: chargeId,
        // Already have the full Stripe Invoice object from the webhook
        // payload — persist the PDF/hosted links here too (idempotent with
        // the finalize-time capture, covers invoices from before this
        // existed).
        invoice_pdf_url: stripeInvoice.invoice_pdf ?? null,
        hosted_invoice_url: stripeInvoice.hosted_invoice_url ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq("stripe_invoice_id", stripeInvoice.id)
      .select("id, organization_id, billing_period_start, billing_period_end")
      .single();

    updatedInvoice = data;

    if (updatedInvoice?.id) {
    /**
     * ⛔ ONE PAID CONFERENCE ORDER = ONE QBO DOCUMENT.
     *
     * fulfilConferenceOrder above already queued this order onto
     * qbo_conference_receipt_queue, which posts a Sales Receipt built from the
     * order's own lines: per-line catalog items, pre-tax amounts, and the tax
     * code resolved PER LINE (conference rate for booths/sponsorships, the
     * buyer's province for a bundled dues line).
     *
     * enqueueQBExport posts a second, *different* document from the `invoices`
     * row: mapToQBInvoice emits exactly ONE line for the whole invoice, picks
     * its item by grepping the description for "connected"/"exhibitor", and
     * taxes it with resolveMembershipTaxCode — the ORIGIN-based resolver. For
     * an out-of-Canada buyer that is tax code 3 (no HST) on a sale Stripe just
     * charged 13% on, and it then posts a Payment for the full tax-inclusive
     * total against that under-taxed invoice, leaving an unapplied credit.
     *
     * Card checkouts only ever reached the receipt queue; the hand-made booth
     * invoices only ever reached this one. The invoice path is the first thing
     * to do both, so it is the first thing that would double-book.
     *
     * ⚠️ Only suppressed when a conference order is actually linked. A
     * type="conference" invoice with no order — the hand-made, off-checkout
     * kind resolveManualConferenceInvoiceItemId was written for — still
     * exports here, because nothing else would ever post it.
     */
    if (!fulfilledConferenceOrder) {
      await enqueueQBExport(updatedInvoice.id);
    } else {
      // An order invoiced at the desk since invoices post at issue is already
      // in QuickBooks as an Invoice: reopen its row so the payment goes against
      // it. The receipt worker skips that order. One not posted at issue (it
      // predates the rule, or its posting failed) is left to the receipt.
      const { data: postedRow } = await db
        .from("qbo_export_queue")
        .select("qbo_invoice_id")
        .eq("invoice_id", updatedInvoice.id)
        .maybeSingle();
      if (postedRow?.qbo_invoice_id) await enqueueQBExport(updatedInvoice.id);
    }
    }
  }

  // Prefer the DB foreign key over Stripe metadata as the source of truth;
  // fall back to metadata for invoices this webhook can't match locally.
  const orgId = updatedInvoice?.organization_id ?? metadataOrgId ?? null;
  if (
    updatedInvoice?.organization_id &&
    metadataOrgId &&
    updatedInvoice.organization_id !== metadataOrgId
  ) {
    console.warn(
      `invoice.paid: org mismatch for invoice ${stripeInvoice.id} — local invoice says ${updatedInvoice.organization_id}, Stripe metadata says ${metadataOrgId}`
    );
  }

  if (!orgId) return;

  // Advance membership state through the shared settlement helper — the same
  // one markInvoicePaidOutOfBand uses, so a cheque settled in QuickBooks and
  // a card paid through Stripe buy the year identically. Invoices created by
  // createProgramInvoice always carry billing_period_start/end; ones without
  // a period buy no time and only lift an org out of grace.
  await settlePaidInvoiceMembership({
    organizationId: orgId,
    invoiceId: updatedInvoice?.id ?? null,
    billingPeriodStart: updatedInvoice?.billing_period_start ?? null,
    billingPeriodEnd: updatedInvoice?.billing_period_end ?? null,
    triggeredBy: "stripe_webhook",
    idempotencyKey: stripeInvoice.id,
  });
}

async function handleInvoicePaymentFailed(
  stripeInvoice: Stripe.Invoice,
  db: AdminClient
) {
  const orgId = stripeInvoice.metadata?.org_id;

  if (stripeInvoice.id) {
    const { data: localInvoice } = await db
      .from("invoices")
      .select("id, status, payment_source, paid_out_of_band_at")
      .eq("stripe_invoice_id", stripeInvoice.id)
      .maybeSingle();

    if (localInvoice) {
      if (
        localInvoice.paid_out_of_band_at ||
        localInvoice.payment_source === "quickbooks" ||
        localInvoice.payment_source === "manual"
      ) {
        console.info(
          `invoice.payment_failed: skipped — invoice ${localInvoice.id} already paid out-of-band`
        );
        return;
      }

      await db
        .from("invoices")
        .update({
          status: "pending_settlement",
          updated_at: new Date().toISOString(),
        })
        .eq("id", localInvoice.id);
    }
  }

  if (orgId) {
    const { data: org } = await db
      .from("organizations")
      .select("membership_status")
      .eq("id", orgId)
      .single();

    if (org?.membership_status === "active") {
      await transitionMembershipState(
        orgId,
        "grace",
        "stripe_webhook",
        null,
        "Renewal payment failed"
      );
    }
  }
}

// The charge snapshot on a charge.refunded webhook event is not guaranteed
// to have caught up with `refunds.data` yet. Stripe's own list endpoint is
// authoritative and sorts most-recent-first, matching the ordering
// assumption the caller already makes about `charge.refunds.data[0]`.
async function fetchLatestRefundForCharge(chargeId: string): Promise<Stripe.Refund | null> {
  try {
    const refunds = await stripe.refunds.list({ charge: chargeId, limit: 1 });
    return refunds.data[0] ?? null;
  } catch (err) {
    console.error(`charge.refunded: failed to list refunds for charge ${chargeId}:`, err);
    return null;
  }
}

async function handleChargeRefunded(
  charge: Stripe.Charge,
  db: AdminClient
): Promise<EventProcessingContext> {
  const chargeMetadataOrderId = charge.metadata?.conference_order_id ?? null;
  if (chargeMetadataOrderId) {
    const { error: conferenceRefundError } = await db.rpc("process_conference_order_refund", {
      p_order_id: chargeMetadataOrderId,
      p_refund_amount_cents: charge.amount_refunded,
    });

    if (conferenceRefundError) {
      throw new Error(
        `Failed to update conference order refund (${chargeMetadataOrderId}): ${conferenceRefundError.message}`
      );
    }

    // A fully refunded order takes down the sponsorship it bought.
    const { data: refundedOrder } = await db
      .from("conference_orders")
      .select("status")
      .eq("id", chargeMetadataOrderId)
      .maybeSingle();
    if (refundedOrder && ["refunded", "partially_refunded"].includes(refundedOrder.status)) {
      await settleSponsorAgreementsForRefund({
        orderId: chargeMetadataOrderId,
        fullRefund: refundedOrder.status === "refunded",
      });
    }

    // Each Stripe Refund object carries its own incremental amount (unlike
    // charge.amount_refunded, which is the running cumulative total) — take
    // the most recent one as the refund this event is about. stripe_refund_id
    // is the idempotency key on qbo_conference_refund_queue, so a duplicate
    // delivery (or the admin action having already enqueued the same refund)
    // is naturally a no-op — but only if this handler reports the same real
    // Stripe refund ID that the admin-side call used. The charge snapshot
    // embedded in the webhook event can lag and ship with an empty
    // `refunds.data` (observed in production 2026-08-14), so when that
    // happens we ask the Refunds API directly rather than inventing an ID
    // that will never match and would double-enqueue the refund.
    const latestRefund =
      charge.refunds?.data?.[0] ?? (await fetchLatestRefundForCharge(charge.id));
    if (latestRefund) {
      await enqueueQBConferenceRefund(chargeMetadataOrderId, latestRefund.id, latestRefund.amount);
    } else {
      console.error(
        `charge.refunded: Stripe API returned no refunds for charge ${charge.id} ` +
          `(conference order ${chargeMetadataOrderId}) — falling back to a synthetic ` +
          `refund id, which will NOT dedup against an explicit application-side enqueue`
      );
      await enqueueQBConferenceRefund(
        chargeMetadataOrderId,
        `${charge.id}_${charge.amount_refunded}`,
        charge.amount_refunded
      );
    }

    return { conferenceOrderId: chargeMetadataOrderId };
  }

  const { data: localInvoice } = await db
    .from("invoices")
    .select("id, total_cents, status")
    .eq("stripe_charge_id", charge.id)
    .maybeSingle();

  if (!localInvoice) {
    if (charge.payment_intent) {
      const piId =
        typeof charge.payment_intent === "string"
          ? charge.payment_intent
          : charge.payment_intent.id;

      const { data: invoiceByPi } = await db
        .from("invoices")
        .select("id, total_cents, status")
        .eq("stripe_payment_intent_id", piId)
        .maybeSingle();

      if (invoiceByPi) {
        await processRefundUpdate(invoiceByPi, charge, db);
        return { conferenceOrderId: null };
      }

      // An invoice paid on Stripe's hosted page stores neither the charge nor
      // the payment intent on our row (107 of 116 since July 2026), so a
      // refund issued from the Stripe dashboard found nothing and never
      // reached QuickBooks. Ask Stripe which invoice the payment paid.
      const { data: payments } = await stripe.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: piId },
      });
      const stripeInvoiceId = payments.find((p) => p.status === "paid")?.invoice;
      const stripeInvoiceKey = typeof stripeInvoiceId === "string" ? stripeInvoiceId : stripeInvoiceId?.id;
      if (stripeInvoiceKey) {
        const { data: invoiceByStripeInvoice } = await db
          .from("invoices")
          .select("id, total_cents, status")
          .eq("stripe_invoice_id", stripeInvoiceKey)
          .maybeSingle();
        if (invoiceByStripeInvoice) {
          await processRefundUpdate(invoiceByStripeInvoice, charge, db);
          return { conferenceOrderId: null };
        }
      }
    }

    console.warn(`charge.refunded: no local invoice found for charge ${charge.id}`);
    return { conferenceOrderId: null };
  }

  await processRefundUpdate(localInvoice, charge, db);
  return { conferenceOrderId: null };
}

async function processRefundUpdate(
  localInvoice: { id: string; total_cents: number; status: string },
  charge: Stripe.Charge,
  db: AdminClient
) {
  const refundedAmount = charge.amount_refunded;
  const isFullRefund = refundedAmount >= localInvoice.total_cents;

  await db
    .from("invoices")
    .update({
      status: isFullRefund ? "refunded_full" : "refunded_partial",
      refunded_at: new Date().toISOString(),
      refund_amount_cents: refundedAmount,
      updated_at: new Date().toISOString(),
    })
    .eq("id", localInvoice.id);

  // An invoiced conference order (a sponsorship billed with terms) carries its
  // order on the invoice. A full refund takes down what the order bought.
  const { data: invoiceMeta } = await db.from("invoices").select("metadata").eq("id", localInvoice.id).maybeSingle();
  const invoicedOrderId = (invoiceMeta?.metadata as Record<string, unknown> | null)?.conference_order_id;
  if (typeof invoicedOrderId === "string") {
    await settleSponsorAgreementsForRefund({ orderId: invoicedOrderId, fullRefund: isFullRefund });
  }

  // Same "latest refund object, fall back to a synthesized id" pattern as
  // handleChargeRefunded's conference path above — stripe_refund_id is the
  // idempotency key, so this is a no-op if processRefund (billing.ts) already
  // enqueued the same refund.
  const latestRefund = charge.refunds?.data?.[0];
  if (latestRefund) {
    await enqueueQBExportRefund(localInvoice.id, latestRefund.id, refundedAmount);
  } else {
    await enqueueQBExportRefund(localInvoice.id, `${charge.id}_${refundedAmount}`, refundedAmount);
  }
}

export function toWebhookPayloadJson(event: Stripe.Event): Json {
  return JSON.parse(JSON.stringify(event.data.object)) as Json;
}
