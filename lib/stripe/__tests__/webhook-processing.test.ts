import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

/**
 * Phase 0 characterization tests for the conference money path
 * (docs/CONFERENCE_V2_BLUEPRINT.md).
 *
 * These pin the current behavior of the webhook → process_conference_order_paid
 * seam before Phase 3 extends it to mint grant balances. If a test here breaks,
 * the payment contract changed — make sure that was intentional.
 */

const {
  transitionMembershipStateMock,
  enqueueQBExportMock,
  enqueueQBConferenceReceiptMock,
  enqueueQBConferenceRefundMock,
  createAdminClientMock,
  stripeInvoicesRetrieveMock,
  stripeInvoicesVoidInvoiceMock,
  stripeInvoicesDelMock,
  stripeRefundsListMock,
  stripeInvoicePaymentsListMock,
  enqueueQBExportRefundMock,
  resolveAssigneeForEmailMock,
  findExistingUserByEmailMock,
} = vi.hoisted(() => ({
  transitionMembershipStateMock: vi.fn(),
  enqueueQBExportMock: vi.fn(),
  enqueueQBConferenceReceiptMock: vi.fn(),
  enqueueQBConferenceRefundMock: vi.fn(),
  createAdminClientMock: vi.fn(),
  stripeInvoicesRetrieveMock: vi.fn(),
  stripeInvoicesVoidInvoiceMock: vi.fn(),
  stripeInvoicesDelMock: vi.fn(),
  stripeRefundsListMock: vi.fn(),
  stripeInvoicePaymentsListMock: vi.fn(),
  enqueueQBExportRefundMock: vi.fn(),
  resolveAssigneeForEmailMock: vi.fn(),
  findExistingUserByEmailMock: vi.fn(),
}));

vi.mock("@/lib/utils", () => ({
  parseUTC: (s: string) => new Date(s),
}));
vi.mock("@/lib/membership/state-machine", () => ({
  transitionMembershipState: transitionMembershipStateMock,
}));
vi.mock("@/lib/quickbooks/export", () => ({
  enqueueQBExport: enqueueQBExportMock,
  enqueueQBExportRefund: enqueueQBExportRefundMock,
}));
// lib/quickbooks/conference-export.ts (pulled in unmocked by
// handleCheckoutSessionCompleted/handleChargeRefunded) calls createAdminClient()
// itself — these webhook tests inject `db` directly into processStripeWebhookEvent
// rather than configuring createAdminClientMock's return value, so an unmocked
// conference-export would always see an undefined admin client. Not the focus
// of these tests (which pin the webhook -> RPC seam), same treatment as
// enqueueQBExport above.
vi.mock("@/lib/quickbooks/conference-export", () => ({
  enqueueQBConferenceReceipt: enqueueQBConferenceReceiptMock,
  enqueueQBConferenceRefund: enqueueQBConferenceRefundMock,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: createAdminClientMock,
}));
// lib/membership/renewal-activation.ts (pulled in unmocked by this suite via
// handleInvoicePaid) imports the real stripe client to void pending renewal
// invoices — mock it here rather than requiring STRIPE_SECRET_KEY in tests.
// refunds.list is used by fetchLatestRefundForCharge (charge.refunded handling).
vi.mock("@/lib/stripe/client", () => ({
  stripe: {
    invoices: {
      retrieve: stripeInvoicesRetrieveMock,
      voidInvoice: stripeInvoicesVoidInvoiceMock,
      del: stripeInvoicesDelMock,
    },
    refunds: {
      list: stripeRefundsListMock,
    },
    invoicePayments: {
      list: stripeInvoicePaymentsListMock,
    },
  },
}));
// lib/actions/conference-people.ts / conference-entity-commerce.ts (pulled in
// unmocked by mintRegistrationAttendeesFromOrder) import @/lib/auth/guards
// etc. — mock the two functions actually used rather than requiring auth
// context in these webhook tests.
vi.mock("@/lib/actions/conference-people", () => ({
  resolveAssigneeForEmail: resolveAssigneeForEmailMock,
}));
vi.mock("@/lib/actions/conference-entity-commerce", () => ({
  findExistingUserByEmail: findExistingUserByEmailMock,
}));
// lib/comms/conference-triggers.ts pulls in the real comms send chain
// (@/lib/email/send etc.) — stub the one entry point these webhook tests
// exercise rather than exercising real email sending. Mocked by relative
// path (not "@/...") since only relative specifiers reliably resolve to
// the same module identity as the "../comms/conference-triggers" imports
// used from lib/conference/registration-mint.ts and this file's own
// webhook-processing.ts — see note above on the @/ alias resolver.
vi.mock("../../comms/conference-triggers", () => ({
  triggerConferenceRegistrationConfirmation: vi.fn(),
  triggerConferencePaymentConfirmation: vi.fn(),
}));

import {
  extractConferenceOrderIdFromStripeEvent,
  isHandledStripeWebhookEvent,
  processStripeWebhookEvent,
  recordConferenceWebhookEvent,
} from "../webhook-processing";
import { callsFor, makeFakeDb } from "../../test/fake-supabase";
import { triggerConferencePaymentConfirmation } from "../../comms/conference-triggers";

function checkoutSessionEvent(overrides: {
  metadata?: Record<string, string>;
  payment_intent?: unknown;
  eventId?: string;
}): Stripe.Event {
  return {
    id: overrides.eventId ?? "evt_test_1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        metadata: overrides.metadata ?? {},
        payment_intent: overrides.payment_intent ?? null,
      },
    },
  } as unknown as Stripe.Event;
}

function chargeRefundedEvent(overrides: {
  metadata?: Record<string, string>;
  amountRefunded?: number;
  paymentIntent?: unknown;
}): Stripe.Event {
  return {
    id: "evt_refund_1",
    type: "charge.refunded",
    data: {
      object: {
        id: "ch_test_1",
        metadata: overrides.metadata ?? {},
        amount_refunded: overrides.amountRefunded ?? 0,
        payment_intent: overrides.paymentIntent ?? null,
      },
    },
  } as unknown as Stripe.Event;
}

const CONFERENCE_METADATA = {
  checkout_kind: "conference",
  conference_order_id: "order-1",
  conference_id: "conf-1",
  organization_id: "org-1",
  user_id: "user-1",
};

beforeEach(() => {
  vi.clearAllMocks();
  // Default: no refunds on file yet — individual tests override via
  // stripeRefundsListMock.mockResolvedValue(...) where the refund id/amount matters.
  stripeRefundsListMock.mockResolvedValue({ data: [] });
});

// ---------------------------------------------------------------------------
// Event routing helpers
// ---------------------------------------------------------------------------

describe("isHandledStripeWebhookEvent", () => {
  it("handles exactly the five money-path event types", () => {
    expect(isHandledStripeWebhookEvent("checkout.session.completed")).toBe(true);
    expect(isHandledStripeWebhookEvent("invoice.paid")).toBe(true);
    expect(isHandledStripeWebhookEvent("invoice.payment_failed")).toBe(true);
    expect(isHandledStripeWebhookEvent("charge.refunded")).toBe(true);
    expect(isHandledStripeWebhookEvent("payment_intent.succeeded")).toBe(false);
    expect(isHandledStripeWebhookEvent("customer.created")).toBe(false);
  });

  it("handles invoice.voided", () => {
    // Without this a dashboard void never reached us: invoices.status stayed
    // "invoiced" forever, the renewal chase kept treating the org as owing, and
    // receivables totalled from that column over-counted. Shoes for Crews sat
    // voided in Stripe and open here for weeks before anyone noticed.
    expect(isHandledStripeWebhookEvent("invoice.voided")).toBe(true);
  });

  it("still ignores the other invoice lifecycle events", () => {
    // Narrow on purpose — finalization and creation say nothing about whether
    // money is owed.
    expect(isHandledStripeWebhookEvent("invoice.created")).toBe(false);
    expect(isHandledStripeWebhookEvent("invoice.finalized")).toBe(false);
    expect(isHandledStripeWebhookEvent("invoice.marked_uncollectible")).toBe(false);
  });
});

describe("extractConferenceOrderIdFromStripeEvent", () => {
  it("reads conference_order_id from checkout session metadata", () => {
    const event = checkoutSessionEvent({ metadata: { conference_order_id: "order-9" } });
    expect(extractConferenceOrderIdFromStripeEvent(event)).toBe("order-9");
  });

  it("returns null for checkout sessions without conference metadata", () => {
    const event = checkoutSessionEvent({ metadata: {} });
    expect(extractConferenceOrderIdFromStripeEvent(event)).toBeNull();
  });

  it("reads conference_order_id from refunded charge metadata", () => {
    const event = chargeRefundedEvent({ metadata: { conference_order_id: "order-7" } });
    expect(extractConferenceOrderIdFromStripeEvent(event)).toBe("order-7");
  });

  it("returns null for other event types", () => {
    const event = {
      id: "evt_x",
      type: "invoice.paid",
      data: { object: { metadata: { conference_order_id: "order-7" } } },
    } as unknown as Stripe.Event;
    expect(extractConferenceOrderIdFromStripeEvent(event)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Conference order paid: webhook → process_conference_order_paid RPC
// ---------------------------------------------------------------------------

describe("processStripeWebhookEvent — checkout.session.completed (conference)", () => {
  it("marks the order paid via RPC with session + payment intent ids, then clears the cart", async () => {
    const { db, rpc, recorded } = makeFakeDb();
    const event = checkoutSessionEvent({
      metadata: CONFERENCE_METADATA,
      payment_intent: "pi_test_1",
    });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).toHaveBeenCalledExactlyOnceWith("process_conference_order_paid", {
      p_order_id: "order-1",
      p_checkout_session_id: "cs_test_1",
      p_payment_intent_id: "pi_test_1",
    });
    expect(context).toEqual({ conferenceOrderId: "order-1" });

    const cartDelete = recorded.find((entry) => entry.table === "cart_items");
    expect(cartDelete).toBeDefined();
    expect(cartDelete!.calls.map((call) => call.method)).toEqual(["delete", "eq", "eq", "eq"]);
    expect(cartDelete!.calls.filter((call) => call.method === "eq").map((call) => call.args)).toEqual([
      ["conference_id", "conf-1"],
      ["organization_id", "org-1"],
      ["user_id", "user-1"],
    ]);
  });

  it("extracts the payment intent id when Stripe sends an expanded object", async () => {
    const { db, rpc } = makeFakeDb();
    const event = checkoutSessionEvent({
      metadata: CONFERENCE_METADATA,
      payment_intent: { id: "pi_expanded_1" },
    });

    await processStripeWebhookEvent(event, db as never);

    expect(rpc).toHaveBeenCalledWith(
      "process_conference_order_paid",
      expect.objectContaining({ p_payment_intent_id: "pi_expanded_1" })
    );
  });

  it("passes undefined payment intent when the session has none", async () => {
    const { db, rpc } = makeFakeDb();
    const event = checkoutSessionEvent({ metadata: CONFERENCE_METADATA, payment_intent: null });

    await processStripeWebhookEvent(event, db as never);

    expect(rpc).toHaveBeenCalledWith(
      "process_conference_order_paid",
      expect.objectContaining({ p_payment_intent_id: undefined })
    );
  });

  it("throws when the paid RPC fails so the webhook retries", async () => {
    const { db } = makeFakeDb(
      {},
      { process_conference_order_paid: { error: { message: "ORDER_NOT_FOUND:order-1" } } }
    );
    const event = checkoutSessionEvent({ metadata: CONFERENCE_METADATA });

    await expect(processStripeWebhookEvent(event, db as never)).rejects.toThrow(
      /order-1.*ORDER_NOT_FOUND|ORDER_NOT_FOUND/
    );
  });

  it("still succeeds when cart clearing fails (cart cleanup is best-effort)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeFakeDb({
      cart_items: [{ error: { message: "boom" } }],
    });
    const event = checkoutSessionEvent({ metadata: CONFERENCE_METADATA });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(context).toEqual({ conferenceOrderId: "order-1" });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("skips cart clearing when conference/org/user metadata is incomplete", async () => {
    const { db, rpc, from } = makeFakeDb();
    const event = checkoutSessionEvent({
      metadata: {
        checkout_kind: "conference",
        conference_order_id: "order-1",
        // conference_id / organization_id / user_id missing
      },
    });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).toHaveBeenCalledOnce();
    expect(from).not.toHaveBeenCalledWith("cart_items");
    expect(context).toEqual({ conferenceOrderId: "order-1" });
  });

  it("routes event-ticket checkouts away from the conference RPC", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, rpc } = makeFakeDb();
    // Incomplete event-ticket metadata → handler logs and returns early.
    const event = checkoutSessionEvent({ metadata: { source: "event_ticket" } });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).not.toHaveBeenCalled();
    expect(context).toEqual({ conferenceOrderId: null });
    consoleError.mockRestore();
  });

  it("does NOT process the order when checkout_kind is missing, even with an order id present", async () => {
    // Characterization: without checkout_kind=conference the handler falls through
    // to the membership path but still surfaces the order id in its context.
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, rpc } = makeFakeDb();
    const event = checkoutSessionEvent({
      metadata: { conference_order_id: "order-1" },
    });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).not.toHaveBeenCalled();
    expect(context).toEqual({ conferenceOrderId: "order-1" });
    consoleWarn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Conference order refunded: webhook → process_conference_order_refund RPC
// ---------------------------------------------------------------------------

describe("processStripeWebhookEvent — charge.refunded (conference)", () => {
  it("forwards the refunded amount to the refund RPC", async () => {
    const { db, rpc } = makeFakeDb();
    const event = chargeRefundedEvent({
      metadata: { conference_order_id: "order-5" },
      amountRefunded: 12_345,
    });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).toHaveBeenCalledExactlyOnceWith("process_conference_order_refund", {
      p_order_id: "order-5",
      p_refund_amount_cents: 12_345,
    });
    expect(context).toEqual({ conferenceOrderId: "order-5" });
  });

  it("throws when the refund RPC fails so the webhook retries", async () => {
    const { db } = makeFakeDb(
      {},
      { process_conference_order_refund: { error: { message: "no such order" } } }
    );
    const event = chargeRefundedEvent({ metadata: { conference_order_id: "order-5" } });

    await expect(processStripeWebhookEvent(event, db as never)).rejects.toThrow(/order-5/);
  });

  it("falls back to invoice lookup for non-conference refunds", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, rpc } = makeFakeDb({
      invoices: [{ data: null }],
    });
    const event = chargeRefundedEvent({ metadata: {}, amountRefunded: 100 });

    const context = await processStripeWebhookEvent(event, db as never);

    expect(rpc).not.toHaveBeenCalled();
    expect(context).toEqual({ conferenceOrderId: null });
    consoleWarn.mockRestore();
  });

  it("finds a dashboard refund's invoice through Stripe when our row stores no charge", async () => {
    // Paid on Stripe's hosted page: our row has the Stripe invoice id but
    // neither the charge nor the payment intent, so only Stripe can say which
    // invoice the refunded payment paid.
    stripeInvoicePaymentsListMock.mockResolvedValueOnce({ data: [{ status: "paid", invoice: "in_portage" }] });
    const { db } = makeFakeDb({
      invoices: [
        { data: null },
        { data: null },
        { data: { id: "inv-portage", total_cents: 100000, status: "paid" } },
      ],
    });
    const event = chargeRefundedEvent({ metadata: {}, amountRefunded: 55900, paymentIntent: "pi_portage" });

    await processStripeWebhookEvent(event, db as never);

    expect(stripeInvoicePaymentsListMock).toHaveBeenCalledWith({
      payment: { type: "payment_intent", payment_intent: "pi_portage" },
    });
    expect(enqueueQBExportRefundMock).toHaveBeenCalledExactlyOnceWith("inv-portage", "ch_test_1_55900", 55900);
  });
});

// ---------------------------------------------------------------------------
// conference_webhook_events audit recording
// ---------------------------------------------------------------------------

describe("recordConferenceWebhookEvent", () => {
  it("records success rows for conference orders", async () => {
    const { db, recorded } = makeFakeDb();
    const event = checkoutSessionEvent({ metadata: CONFERENCE_METADATA, eventId: "evt_rec_1" });

    await recordConferenceWebhookEvent({
      db: db as never,
      event,
      conferenceOrderId: "order-1",
      success: true,
    });

    const row = recorded.find((entry) => entry.table === "conference_webhook_events");
    expect(row).toBeDefined();
    const upsert = row!.calls.find((call) => call.method === "upsert");
    expect(upsert!.args[0]).toMatchObject({
      stripe_event_id: "evt_rec_1",
      event_type: "checkout.session.completed",
      conference_order_id: "order-1",
      success: true,
      error_message: null,
    });
  });

  it("records failures with the error message", async () => {
    const { db, recorded } = makeFakeDb();
    const event = chargeRefundedEvent({ metadata: { conference_order_id: "order-5" } });

    await recordConferenceWebhookEvent({
      db: db as never,
      event,
      conferenceOrderId: "order-5",
      success: false,
      errorMessage: "RPC exploded",
    });

    const row = recorded.find((entry) => entry.table === "conference_webhook_events");
    const upsert = row!.calls.find((call) => call.method === "upsert");
    expect(upsert!.args[0]).toMatchObject({
      conference_order_id: "order-5",
      success: false,
      error_message: "RPC exploded",
    });
  });

  it("records checkout/refund events even without a resolved order id", async () => {
    const { db, from } = makeFakeDb();
    const event = checkoutSessionEvent({ metadata: {} });

    await recordConferenceWebhookEvent({
      db: db as never,
      event,
      conferenceOrderId: null,
      success: true,
    });

    expect(from).toHaveBeenCalledWith("conference_webhook_events");
  });

  it("skips recording for unrelated events without an order id", async () => {
    const { db, from } = makeFakeDb();
    const event = {
      id: "evt_inv",
      type: "invoice.paid",
      data: { object: {} },
    } as unknown as Stripe.Event;

    await recordConferenceWebhookEvent({
      db: db as never,
      event,
      conferenceOrderId: null,
      success: true,
    });

    expect(from).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// invoice.voided — a void must never read as a cancellation
// ---------------------------------------------------------------------------

function invoiceVoidedEvent(id: string): Stripe.Event {
  return {
    id: `evt_${id}`,
    type: "invoice.voided",
    data: { object: { id, object: "invoice" } },
  } as unknown as Stripe.Event;
}

describe("processStripeWebhookEvent — invoice.voided", () => {
  it("no-ops on the echo from a bundled booth/partnership checkout", async () => {
    // The partner-pays-booth-and-partnership-together case.
    // activateMembershipRenewal() voids the org's leftover standalone
    // membership invoice LOCALLY FIRST (renewal-activation.ts), then calls
    // stripe.invoices.voidInvoice() — which Stripe echoes straight back here
    // as invoice.voided. They paid in a different lane; the echo must not
    // rewrite the row and must not touch their membership.
    const { db, recorded } = makeFakeDb({
      invoices: [{ data: { id: "inv-1", status: "voided", organization_id: "org-1" } }],
    });

    await processStripeWebhookEvent(invoiceVoidedEvent("in_bundled"), db as never);

    expect(callsFor(recorded, "invoices").filter((c) => c.method === "update")).toEqual([]);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
  });

  it("voids a live invoice without touching membership status", async () => {
    // Membership state is driven by expiry dates and payments, never by
    // invoice status. Voiding stops the chase; it does not cancel anybody.
    const { db, recorded } = makeFakeDb({
      invoices: [
        { data: { id: "inv-2", status: "invoiced", organization_id: "org-2" } },
        { data: null, error: null },
      ],
    });

    await processStripeWebhookEvent(invoiceVoidedEvent("in_live"), db as never);

    const update = callsFor(recorded, "invoices").find((c) => c.method === "update");
    expect(update?.args[0]).toMatchObject({ status: "voided" });
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(recorded.some((r) => r.table === "organizations")).toBe(false);
  });

  it("refuses to overwrite an invoice that is already paid", async () => {
    // A void landing on settled money is a contradiction to surface, not to
    // resolve by fiat — otherwise a stray dashboard click erases real revenue.
    const { db, recorded } = makeFakeDb({
      invoices: [{ data: { id: "inv-3", status: "paid", organization_id: "org-3" } }],
    });

    await processStripeWebhookEvent(invoiceVoidedEvent("in_paid"), db as never);

    expect(callsFor(recorded, "invoices").filter((c) => c.method === "update")).toEqual([]);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// invoice.paid — one paid conference order must produce ONE QBO document
// ---------------------------------------------------------------------------

function invoicePaidEvent(id: string, paymentIntent: string | null = null): Stripe.Event {
  return {
    id: `evt_${id}`,
    type: "invoice.paid",
    data: {
      object: {
        id,
        object: "invoice",
        metadata: { org_id: "org-1" },
        payment_intent: paymentIntent,
        invoice_pdf: null,
        hosted_invoice_url: null,
      },
    },
  } as unknown as Stripe.Event;
}

describe("processStripeWebhookEvent — invoice.paid (conference order)", () => {
  beforeEach(() => {
    // settlePaidInvoiceMembership reaches for its OWN admin client rather than
    // the injected db. These invoices carry no billing period, so it only
    // reads membership_status and no-ops for an org that is already active.
    const { db: settleDb } = makeFakeDb({
      organizations: [{ data: { membership_status: "active" } }],
    });
    createAdminClientMock.mockReturnValue(settleDb);
  });

  it("queues the conference sales receipt and NOT the invoice export", async () => {
    // ⛔ The regression this pins: both queues firing posts the same money
    // twice — a correct per-line Sales Receipt from the order, plus a
    // single-line Invoice whose item is grepped out of the description and
    // whose tax code comes from the ORIGIN-based membership resolver. For an
    // out-of-Canada buyer that second document carries no HST on a sale
    // Stripe charged 13% on, and its Payment is posted for the full
    // tax-inclusive total, leaving an unapplied credit.
    const { db } = makeFakeDb({
      invoices: [
        { data: { id: "inv-1" } },
        {
          data: {
            id: "inv-1",
            organization_id: "org-1",
            billing_period_start: null,
            billing_period_end: null,
          },
        },
      ],
      conference_orders: [
        { data: { id: "order-1", conference_id: "conf-1", organization_id: "org-1", status: "pending" } },
        { data: { status: "pending", expires_at: null } },
      ],
      conference_order_items: [{ data: [] }],
    });

    await processStripeWebhookEvent(invoicePaidEvent("in_conf_1", "pi_conf_1"), db as never);

    expect(enqueueQBConferenceReceiptMock).toHaveBeenCalledExactlyOnceWith("order-1");
    expect(enqueueQBExportMock).not.toHaveBeenCalled();
  });

  it("reopens the invoice export when the order went to QuickBooks as an Invoice at issue", async () => {
    // Posted as a per-line Invoice the day it went out: the payment is applied
    // to that Invoice, and the receipt worker skips the order.
    const { db } = makeFakeDb({
      invoices: [
        { data: { id: "inv-1" } },
        { data: { id: "inv-1", organization_id: "org-1", billing_period_start: null, billing_period_end: null } },
      ],
      conference_orders: [
        { data: { id: "order-1", conference_id: "conf-1", organization_id: "org-1", status: "pending" } },
        { data: { status: "pending", expires_at: null } },
      ],
      conference_order_items: [{ data: [] }],
      qbo_export_queue: [{ data: { qbo_invoice_id: "qb-inv-9" } }],
    });

    await processStripeWebhookEvent(invoicePaidEvent("in_conf_1", "pi_conf_1"), db as never);

    expect(enqueueQBExportMock).toHaveBeenCalledExactlyOnceWith("inv-1");
  });

  it("fulfils the order through the same RPC a card payment uses", async () => {
    // Same seat, same receipt, same badge — only the payment instrument
    // differs. The checkout session id stays null rather than being filled
    // with an invoice id that is not one.
    const { db, rpc } = makeFakeDb({
      invoices: [
        { data: { id: "inv-2" } },
        { data: { id: "inv-2", organization_id: "org-1", billing_period_start: null, billing_period_end: null } },
      ],
      conference_orders: [
        { data: { id: "order-2", conference_id: "conf-1", organization_id: "org-1", status: "pending" } },
        { data: { status: "pending", expires_at: null } },
      ],
      conference_order_items: [{ data: [] }],
    });

    await processStripeWebhookEvent(invoicePaidEvent("in_conf_2", "pi_conf_2"), db as never);

    expect(rpc).toHaveBeenCalledWith("process_conference_order_paid", {
      p_order_id: "order-2",
      p_checkout_session_id: null,
      p_payment_intent_id: "pi_conf_2",
    });
  });

  it("still exports a conference invoice that has no order behind it", async () => {
    // ⚠️ The hand-made, off-checkout booth invoice — the case
    // resolveManualConferenceInvoiceItemId was written for. Nothing else
    // would ever post it, so suppressing this export would lose it entirely.
    const { db } = makeFakeDb({
      invoices: [
        { data: { id: "inv-3" } },
        { data: { id: "inv-3", organization_id: "org-1", billing_period_start: null, billing_period_end: null } },
      ],
      conference_orders: [{ data: null }],
    });

    await processStripeWebhookEvent(invoicePaidEvent("in_manual"), db as never);

    expect(enqueueQBConferenceReceiptMock).not.toHaveBeenCalled();
    expect(enqueueQBExportMock).toHaveBeenCalledExactlyOnceWith("inv-3");
  });
});

describe("processStripeWebhookEvent — invoice.paid passes the buyer through", () => {
  beforeEach(() => {
    const { db: settleDb } = makeFakeDb({
      organizations: [{ data: { membership_status: "active" } }],
    });
    createAdminClientMock.mockReturnValue(settleDb);
  });

  it("confirms to the buyer, and leaves the cart alone", async () => {
    // ⛔ triggerConferencePaymentConfirmation is gated on
    // `conferenceId && orgId && userId`. The card path gets userId from the
    // Stripe session; the invoice path has to read it off the order row. Miss
    // it and the buyer pays and is never emailed a confirmation, silently.
    //
    // ⛔ The cart is NOT cleared here. The invoice emptied it when it was
    // issued, and by the time it is paid the same person may be building a
    // new cart for this org (2026-12-08).
    const { db, recorded } = makeFakeDb({
      invoices: [
        { data: { id: "inv-9" } },
        { data: { id: "inv-9", organization_id: "org-1", billing_period_start: null, billing_period_end: null } },
      ],
      conference_orders: [
        { data: { id: "order-9", conference_id: "conf-1", organization_id: "org-1", user_id: "user-9", status: "pending" } },
        { data: { status: "pending", expires_at: null } },
      ],
      conference_order_items: [{ data: [] }],
    });

    await processStripeWebhookEvent(invoicePaidEvent("in_conf_9", "pi_conf_9"), db as never);

    expect(triggerConferencePaymentConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ conferenceId: "conf-1", organizationId: "org-1", userId: "user-9" })
    );
    expect(recorded.find((r) => r.table === "cart_items")).toBeUndefined();
  });
});
