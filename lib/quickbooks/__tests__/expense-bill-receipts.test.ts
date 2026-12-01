import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/ops/alerts", () => ({ raiseAlertIfNotOpen: vi.fn() }));
vi.mock("@/lib/data", () => ({ isFeatureEnabled: vi.fn() }));

const qb = vi.hoisted(() => ({
  attachFileToQBBill: vi.fn(),
  createQBBill: vi.fn(),
  createQBVendor: vi.fn(),
  fetchQBBillAttachmentNotes: vi.fn(),
  fetchQBBookCloseDate: vi.fn(),
  fetchQBTaxCodes: vi.fn(),
  fetchQBTaxRate: vi.fn(),
  findQBDocumentByDocNumber: vi.fn(),
  findQBVendor: vi.fn(),
}));
vi.mock("../client", async (original) => ({ ...(await original<object>()), ...qb }));
vi.mock("../export", () => ({ resolveMembershipTaxCode: async () => "13" }));

const claims = vi.hoisted(() => ({ lines: [] as unknown[] }));
vi.mock("@/lib/expenses/claims", () => ({
  loadExpenseProgram: async () => ({
    name: "Travel Bursary 2027",
    qboExpenseAccountId: "77",
    categories: [
      { key: "hotel", label: "Hotel", measure: "amount", taxKind: "hst_on" },
      { key: "airfare", label: "Airfare", measure: "amount", taxKind: null },
    ],
  }),
  loadClaimRow: async () => ({ id: "claim", program_id: "p", organization_id: "org", status: "approved", payee_type: "organization" }),
  loadLinesAndReceipts: async () => ({ lines: claims.lines, lineIds: { hotel: "line-hotel", airfare: "line-air" } }),
  payeeFromRow: () => ({ type: "organization", name: "Lakeland College", addressLine1: "1 College Rd", city: "Lloydminster", province: "AB" }),
}));

import { postClaim } from "../expense-bills";

const hotel = { categoryKey: "hotel", amountCents: 58830, taxCents: 7648, taxKind: "hst_on", distanceKm: null, description: null, receiptCount: 2 };
const receipts = [
  { id: "r1", line_id: "line-hotel", storage_path: "a", file_name: "folio.pdf", content_type: "application/pdf" },
  { id: "r2", line_id: "line-hotel", storage_path: "b", file_name: "slip.png", content_type: "image/png" },
];

/** The writes, and the line ids the receipts were read for. */
let updates: Array<{ table: string; values: Record<string, unknown> }>;
let readLines: string[];
function db() {
  return {
    from: (table: string) => ({
      update: (values: Record<string, unknown>) => ({ eq: async () => (updates.push({ table, values }), { error: null }) }),
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { name: "Lakeland College", quickbooks_vendor_id: null } }) }),
        in: (_: string, ids: string[]) => ((readLines = ids), { order: async () => ({ data: receipts.filter((r) => ids.includes(r.line_id)), error: null }) }),
      }),
    }),
    storage: { from: () => ({ download: async (p: string) => ({ data: new Blob([p]), error: null }) }) },
  } as never;
}
const row = (over = {}) => ({ id: "q", expense_claim_id: "claim", qbo_bill_id: null as string | null, retry_count: 0, max_retries: 3, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  updates = [];
  claims.lines = [hotel];
  qb.findQBDocumentByDocNumber.mockResolvedValue(null);
  qb.findQBVendor.mockResolvedValue({ Id: "v1" });
  qb.fetchQBTaxRate.mockResolvedValue({ id: "27", percent: 13 });
  qb.fetchQBBookCloseDate.mockResolvedValue(null);
  qb.createQBBill.mockResolvedValue({ Id: "900", TotalAmt: 664.78 });
  qb.fetchQBBillAttachmentNotes.mockResolvedValue([]);
  qb.attachFileToQBBill.mockResolvedValue(undefined);
});

describe("the receipts on the Bill", () => {
  it("attaches every receipt, named for its expense, then completes the row", async () => {
    await postClaim(db(), row());
    expect(qb.attachFileToQBBill.mock.calls.map(([bill, f]) => [bill, f.name, f.note])).toEqual([
      ["900", "Hotel - folio.pdf", "CSC receipt r1"],
      ["900", "Hotel - slip.png", "CSC receipt r2"],
    ]);
    expect(updates.at(-1)).toMatchObject({ table: "qbo_expense_bill_queue", values: { status: "completed", qbo_bill_id: "900" } });
  });

  it("records the Bill before the first upload, so a failure never posts a second", async () => {
    qb.attachFileToQBBill.mockRejectedValueOnce(new Error("Intuit is down"));
    const r = row();
    await expect(postClaim(db(), r)).rejects.toThrow("Intuit is down");
    expect(updates.some((u) => u.table === "qbo_expense_bill_queue" && u.values.qbo_bill_id === "900" && !u.values.status)).toBe(true);
    expect(updates.some((u) => u.values.status === "completed")).toBe(false);
    expect(r.qbo_bill_id).toBe("900");

    await postClaim(db(), r);
    expect(qb.createQBBill).toHaveBeenCalledTimes(1);
  });

  it("skips what the Bill already holds", async () => {
    qb.fetchQBBillAttachmentNotes.mockResolvedValue(["CSC receipt r1", ""]);
    await postClaim(db(), row({ qbo_bill_id: "900" }));
    expect(qb.attachFileToQBBill.mock.calls.map(([, f]) => f.note)).toEqual(["CSC receipt r2"]);
    expect(qb.createQBBill).not.toHaveBeenCalled();
  });

  it("leaves out a receipt on a slot that wasn't claimed", async () => {
    claims.lines = [hotel, { ...hotel, categoryKey: "airfare", amountCents: 0, taxCents: 0 }];
    await postClaim(db(), row());
    expect(readLines).toEqual(["line-hotel"]);
  });

  it("uses the vendor Ewa already has, and says who to pay", async () => {
    await postClaim(db(), row());
    expect(qb.findQBVendor).toHaveBeenCalledWith("Lakeland College.");
    expect(qb.createQBVendor).not.toHaveBeenCalled();
    expect(qb.createQBBill.mock.calls[0][0].PrivateNote).toContain("Pay to: Lakeland College, 1 College Rd, Lloydminster, AB");
  });
});
