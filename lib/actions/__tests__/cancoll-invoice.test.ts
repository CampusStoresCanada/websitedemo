import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb } from "@/lib/test/fake-supabase";

/**
 * What CANCOLL actually receives (first sent 2026-12-01): an invoice carrying
 * our GST/HST number, and a report listing exactly the registrations on it.
 */

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  loadCancollBilling: vi.fn(),
  sendTransactional: vi.fn(),
  invoicesCreate: vi.fn(),
  itemsCreate: vi.fn(),
  invoicesRetrieve: vi.fn(),
  accountTaxIds: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({ requireAdmin: async () => ({ ok: true, ctx: { userId: "staff" } }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/ops/audit", () => ({ logAuditEventSafe: vi.fn() }));
vi.mock("@/lib/comms/send", () => ({ sendTransactional: mocks.sendTransactional }));
vi.mock("@/lib/stripe/client", () => ({
  stripe: {
    invoices: { create: mocks.invoicesCreate, retrieve: mocks.invoicesRetrieve },
    invoiceItems: { create: mocks.itemsCreate },
  },
}));
vi.mock("@/lib/stripe/billing", () => ({
  accountTaxIds: mocks.accountTaxIds,
  ensureStripeCustomer: async () => "cus_cancoll",
  finalizeAndSendInvoice: async () => ({ success: true, hostedInvoiceUrl: "https://invoice.example/x" }),
  stripeDueTerms: () => ({ days_until_due: 30 }),
}));
vi.mock("@/lib/conference/cancoll-report", async (original) => ({
  ...(await original<typeof import("@/lib/conference/cancoll-report")>()),
  loadCancollBilling: mocks.loadCancollBilling,
}));
vi.mock("@/lib/conference/seats", () => ({ loadSeatHoldings: vi.fn() }));

import { issueCancollInvoice } from "../cancoll-billing";

const row = (seatId: string, confirmedAt: string, invoiceId: string | null = null) => ({
  seatId,
  organizationId: seatId,
  holderPersonId: "p",
  entityId: "offer",
  institution: `School ${seatId}`,
  delegateName: `Buyer ${seatId}`,
  positionTitle: "Buyer",
  confirmedAt,
  invoiceId,
  invoiceNumber: invoiceId ? "UVG-0001" : null,
  refund: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accountTaxIds.mockResolvedValue(["atxi_1"]);
  mocks.invoicesCreate.mockResolvedValue({ id: "in_1" });
  mocks.invoicesRetrieve
    .mockResolvedValueOnce({ subtotal: 59800, total: 67574 })
    // 11:30 pm Dec 31 in Toronto: already January 1 in UTC.
    .mockResolvedValue({ number: "UVG-0003", due_date: Date.parse("2027-01-01T04:30:00Z") / 1000 });
  mocks.sendTransactional.mockResolvedValue({ success: true });
  mocks.loadCancollBilling.mockResolvedValue({
    conferenceName: "Campus Stores Conference 2027",
    timeZone: "America/Toronto",
    unitCents: 29900,
    qboItemId: "74",
    stripeTaxRateId: "txr",
    qboTaxCodeRef: "13",
    invoiceTo: "lorraine@example.test",
    invoiceCc: ["greg@example.test"],
    invoiceContactName: "Lorraine",
    rows: [
      row("billed-before", "2026-10-01T15:00:00Z", "inv-0"),
      row("switched", "2026-09-16T16:38:00Z"),
      row("november", "2026-11-27T15:00:00Z"),
      row("december", "2026-12-01T12:48:00Z"),
    ],
  });
  const fake = makeFakeDb({
    organizations: [{ data: { id: "org-cancoll", name: "CANCOLL" } }],
    invoices: [{ data: { id: "inv-1", due_date: null } }, { data: null }],
  });
  mocks.createAdminClient.mockReturnValue(fake.db);
});

const issue = () => issueCancollInvoice({ conferenceId: "conf", throughDate: "2026-11-30" });

describe("issueCancollInvoice", () => {
  it("bills what was registered by the day asked for, at $299 a line", async () => {
    const result = await issue();
    expect(result).toMatchObject({ success: true, data: { count: 2, totalCents: 67574, emailed: true } });
    expect(mocks.itemsCreate.mock.calls.map(([i]) => [i.description, i.amount])).toEqual([
      ["Supported Registration: School switched, Buyer switched", 29900],
      ["Supported Registration: School november, Buyer november", 29900],
    ]);
  });

  it("prints our GST/HST number on the invoice", async () => {
    await issue();
    expect(mocks.invoicesCreate).toHaveBeenCalledWith(expect.objectContaining({ account_tax_ids: ["atxi_1"] }));
  });

  it("attaches a report of exactly the registrations on the invoice, totalling everything billed so far", async () => {
    await issue();
    const sent = mocks.sendTransactional.mock.calls[0][0];
    expect(sent.templateKey).toBe("cancoll_invoice_issued");
    expect(sent.cc).toEqual(["greg@example.test"]);
    const csv = sent.attachments[0].content.split("\n");
    expect(csv).toHaveLength(4);
    expect(csv[1]).toBe('"School switched","Buyer switched","Buyer","2026-09-16","299.00","UVG-0003","",""');
    expect(csv[3]).toBe('"Running total: 3 Supported Registrations","","","","897.00","","",""');
  });

  it("gives the due date Stripe shows, not the next day in UTC", async () => {
    await issue();
    expect(mocks.sendTransactional.mock.calls[0][0].variables.due_date).toBe("December 31, 2026");
  });
});
