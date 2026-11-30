import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The renewal button. Two things are pinned: an org that is paid up is told so
 * rather than billed for the year after (NSCC, 2026-11-06, from a tab left
 * open while they paid), and an open invoice is only reused when it bills dues.
 */

const { createAdminClientMock, createProgramInvoiceMock, finalizeAndSendInvoiceMock, stripeRetrieveMock } = vi.hoisted(() => ({
  createAdminClientMock: vi.fn(),
  createProgramInvoiceMock: vi.fn(),
  finalizeAndSendInvoiceMock: vi.fn(),
  stripeRetrieveMock: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({
  requireAuthenticated: vi.fn(async () => ({ ok: true, ctx: { userId: "admin-1", globalRole: "user" } })),
  isGlobalAdmin: () => false,
  canManageOrganization: () => true,
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: createAdminClientMock }));
vi.mock("@/lib/membership/state-machine", () => ({ transitionMembershipState: vi.fn() }));
vi.mock("@/lib/stripe/billing", () => ({
  createProgramInvoice: createProgramInvoiceMock,
  finalizeAndSendInvoice: finalizeAndSendInvoiceMock,
}));
vi.mock("@/lib/stripe/client", () => ({ stripe: { invoices: { retrieve: stripeRetrieveMock } } }));
vi.mock("@/lib/policy/engine", () => ({
  getActivePolicySet: async () => ({ id: "policy-1" }),
  getRenewalConfig: async () => ({ cycle_start_month_day: "09-01", grace_days: 30, reminder_days: [30, 14, 7, 1] }),
}));
vi.mock("@/lib/comms/send", () => ({ sendTransactional: vi.fn() }));
vi.mock("@/lib/ops/alerts", () => ({ raiseAlertIfNotOpen: vi.fn() }));
vi.mock("@/lib/renewal/jobs", () => ({ resolveRenewalRecipients: vi.fn() }));
vi.mock("@/lib/renewal/opt-out-scope", () => ({ resolveOptOutScope: vi.fn() }));

import { renewMembershipNow } from "../renewal";

type Row = { id: string; stripe_invoice_id: string; status: string };

/** `dues` answers the query for invoices that buy a coverage period; `combined` the conference orders billing dues. */
function setup(
  org: { membership_status: string; membership_expires_at: string | null },
  opts: { dues?: Row | null; combined?: Row | null; duesError?: string } = {}
) {
  const invoiceFilters: unknown[][] = [];
  const orderFilters: unknown[][] = [];
  const chain = (filters: unknown[][], end: Record<string, unknown>) => {
    const b: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "not", "or", "order", "limit"]) b[m] = (...a: unknown[]) => (filters.push([m, ...a]), b);
    return Object.assign(b, end);
  };
  createAdminClientMock.mockReturnValue({
    from: (table: string) => {
      if (table === "organizations") return chain([], { single: async () => ({ data: { id: "org-1", name: "NSCC", type: "Member", ...org }, error: null }) });
      if (table === "cart_items") return chain([], { then: (r: (v: unknown) => void) => r({ data: [], error: null }) });
      if (table === "invoices")
        return chain(invoiceFilters, {
          maybeSingle: async () => (opts.duesError ? { data: null, error: { message: opts.duesError } } : { data: opts.dues ?? null, error: null }),
        });
      if (table === "conference_orders")
        return chain(orderFilters, { then: (r: (v: unknown) => void) => r({ data: opts.combined ? [{ invoice: opts.combined }] : [], error: null }) });
      if (table === "renewal_events") return { insert: async () => ({ error: null }) };
      throw new Error(`unexpected table ${table}`);
    },
  });
  return { invoiceFilters, orderFilters };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-06T17:15:55Z"));
  createProgramInvoiceMock.mockResolvedValue({ id: "inv-new", stripe_invoice_id: "in_new" });
  stripeRetrieveMock.mockImplementation(async (id: string) => ({ hosted_invoice_url: `https://pay/${id}` }));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("renewMembershipNow", () => {
  it("tells an org that just paid it is paid up, from a tab still showing the button", async () => {
    setup({ membership_status: "reactivated", membership_expires_at: "2027-08-31" });
    const result = await renewMembershipNow("org-1");
    expect(result.success).toBe(false);
    expect(result.error).toContain("paid through");
    expect(result.error).toContain("2027");
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("lets them renew once the window opens, 30 days before expiry", async () => {
    vi.setSystemTime(new Date("2027-08-02T15:00:00Z"));
    setup({ membership_status: "active", membership_expires_at: "2027-08-31" });
    const result = await renewMembershipNow("org-1");
    expect(result).toEqual({ success: true, invoiceUrl: "https://pay/in_new" });
    expect(createProgramInvoiceMock).toHaveBeenCalledWith("org-1", expect.objectContaining({ billingPeriodEnd: "2028-08-31" }));
  });

  it.each([
    ["locked", "2026-08-31"],
    ["locked", null],
    ["grace", null],
  ])("bills an org with no coverage (%s, expires %s)", async (membership_status, membership_expires_at) => {
    setup({ membership_status, membership_expires_at });
    const result = await renewMembershipNow("org-1");
    expect(result.success).toBe(true);
    expect(createProgramInvoiceMock).toHaveBeenCalledWith("org-1", expect.objectContaining({ billingPeriodEnd: "2027-08-31" }));
  });

  it("reuses an open dues invoice", async () => {
    setup({ membership_status: "locked", membership_expires_at: null }, { dues: { id: "i", stripe_invoice_id: "in_dues", status: "invoiced" } });
    expect(await renewMembershipNow("org-1")).toEqual({ success: true, invoiceUrl: "https://pay/in_dues" });
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("only asks for invoices that buy a coverage period, so a tax correction or a booth is never reused", async () => {
    const { invoiceFilters, orderFilters } = setup({ membership_status: "locked", membership_expires_at: null });
    await renewMembershipNow("org-1");
    expect(invoiceFilters).toContainEqual(["not", "billing_period_end", "is", null]);
    expect(orderFilters).toContainEqual(["eq", "items.offer.kind", "membership_renewal"]);
    expect(createProgramInvoiceMock).toHaveBeenCalled();
  });

  it("reuses a conference invoice that carries the dues, rather than billing them twice", async () => {
    setup({ membership_status: "grace", membership_expires_at: null }, { combined: { id: "i", stripe_invoice_id: "in_kivuto", status: "invoiced" } });
    expect(await renewMembershipNow("org-1")).toEqual({ success: true, invoiceUrl: "https://pay/in_kivuto" });
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("bills nothing when it can't read what is already open", async () => {
    setup({ membership_status: "locked", membership_expires_at: null }, { duesError: "timeout" });
    const result = await renewMembershipNow("org-1");
    expect(result.success).toBe(false);
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });
});
