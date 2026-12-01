import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/ops/alerts", () => ({ raiseAlertIfNotOpen: vi.fn() }));
vi.mock("@/lib/data", () => ({ isFeatureEnabled: vi.fn() }));

import type { TaxKind } from "@/lib/expenses/rules";
import { expenseBillLines, expenseBillTax, expenseVendorName } from "../expense-bills";

const categories = [
  { key: "hotel", label: "Hotel", measure: "amount", rateCentsPerKm: null },
  { key: "airfare", label: "Airfare", measure: "amount", rateCentsPerKm: null },
  { key: "mileage", label: "Mileage", measure: "distance", rateCentsPerKm: 73 },
];

// What the mapping holds today: GST 3, Exempt 4, HST ON 13.
const taxCodes = new Map<TaxKind | null, string>([["gst", "3"], ["hst_on", "13"], [null, "4"]]);
const rates = new Map<TaxKind, { id: string; percent: number }>([
  ["gst", { id: "3", percent: 5 }],
  ["hst_on", { id: "27", percent: 13 }],
]);

// Three hotel nights (room tax in the amount), and a round-trip flight whose
// GST is not 5% of the fare (Ewa's example, 2026-11-06).
const hotel = { categoryKey: "hotel", amountCents: 58830, taxCents: 7648, taxKind: "hst_on" as const, distanceKm: null, description: null };
const flight = { categoryKey: "airfare", amountCents: 84745, taxCents: 3181, taxKind: "gst" as const, distanceKm: null, description: null };
const drive = { categoryKey: "mileage", amountCents: 59276, taxCents: 0, taxKind: null, distanceKm: 812, description: "Lethbridge to Calgary" };

describe("the payable's lines", () => {
  it("posts each expense before tax, under the code for its own tax", () => {
    const lines = expenseBillLines({ categories, lines: [hotel, flight, drive], accountId: "77", taxCodes });
    expect(lines.map((l) => [l.Description, l.Amount, l.AccountBasedExpenseLineDetail.TaxCodeRef?.value])).toEqual([
      ["Hotel", 588.3, "13"],
      ["Airfare", 847.45, "3"],
      ["Mileage: 812 km at $0.73/km (Lethbridge to Calgary)", 592.76, "4"],
    ]);
  });

  it("refuses an expense it has no code for", () => {
    expect(() => expenseBillLines({ categories, lines: [{ ...flight, taxKind: "hst_ns" }], accountId: "77", taxCodes })).toThrow(/Airfare/);
  });
});

describe("the payable's tax", () => {
  const entry = (rate: string, percent: number, amount: number, on: number) => ({
    DetailType: "TaxLineDetail",
    Amount: amount,
    TaxLineDetail: { TaxRateRef: { value: rate }, PercentBased: true, TaxPercent: percent, NetAmountTaxable: on },
  });

  it("states exactly what each receipt shows, under its own rate", () => {
    expect(expenseBillTax([hotel, flight, drive], rates)).toEqual({
      TotalTax: 108.29,
      TaxLine: [entry("27", 13, 76.48, 588.3), entry("3", 5, 31.81, 847.45)],
    });
  });

  it("adds up two expenses under one rate", () => {
    expect(expenseBillTax([hotel, { ...flight, taxKind: "hst_on" }], rates)).toEqual({
      TotalTax: 108.29,
      TaxLine: [entry("27", 13, 108.29, 1435.75)],
    });
  });

  it("states nothing when no tax was paid", () => {
    expect(expenseBillTax([drive], rates)).toBeNull();
  });
});

describe("the vendor's name", () => {
  it("ends with Ewa's period, so it never collides with the school's customer record", () => {
    expect(expenseVendorName("Lakeland College ")).toBe("Lakeland College.");
    expect(expenseVendorName("Niagara Airbus Inc.")).toBe("Niagara Airbus Inc.");
  });
});
