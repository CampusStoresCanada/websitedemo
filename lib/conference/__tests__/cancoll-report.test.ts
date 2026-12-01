import { describe, expect, it, vi } from "vitest";

const loadSeatHoldings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/conference/seats", () => ({ loadSeatHoldings }));

import { makeFakeDb } from "@/lib/test/fake-supabase";
import {
  cancollReportCsv,
  dayInZone,
  loadCancollBilling,
  registrationsToInvoice,
  type CancollRegistration,
} from "../cancoll-report";

/**
 * The CANCOLL registration report (MOU Schedule C) and which registrations an
 * invoice bills (Schedule A: the first covers registrations confirmed on or
 * before November 30, in the conference's own zone).
 */

const row = (over: Partial<CancollRegistration>): CancollRegistration => ({
  seatId: "s1",
  organizationId: "o1",
  holderPersonId: "p1",
  entityId: "offer-1",
  institution: "Keyano College",
  delegateName: "Pat Buyer",
  positionTitle: "Store Manager",
  confirmedAt: "2026-11-14T18:00:00Z",
  invoiceId: null,
  invoiceNumber: null,
  refund: null,
  ...over,
});

const TORONTO = "America/Toronto";
// The end of November 30 in Toronto, exclusive.
const DEC_1 = "2026-12-01T05:00:00.000Z";

describe("registrationsToInvoice", () => {
  it("bills what was confirmed by the end of November 30 in Toronto, and nothing already invoiced", () => {
    const rows = [
      row({ seatId: "early" }),
      // 11:30 pm Nov 30 in Toronto is already December 1 in UTC.
      row({ seatId: "late-evening", confirmedAt: "2026-12-01T04:30:00Z" }),
      row({ seatId: "december", confirmedAt: "2026-12-01T05:00:00Z" }),
      row({ seatId: "billed", invoiceId: "inv-1" }),
    ];
    expect(registrationsToInvoice(rows, DEC_1).map((r) => r.seatId)).toEqual(["early", "late-evening"]);
  });
});

describe("cancollReportCsv", () => {
  it("lists Schedule C's fields, dates in the conference's zone, and ends with the running total", () => {
    const csv = cancollReportCsv(
      [
        row({ confirmedAt: "2026-12-01T04:30:00Z", invoiceId: "inv-1", invoiceNumber: "CSC-0042" }),
        row({
          seatId: "s2",
          institution: "UVic",
          delegateName: "Sam",
          positionTitle: null,
          confirmedAt: "2027-01-05T15:00:00Z",
          invoiceId: "inv-2",
          invoiceNumber: "CSC-0043",
          refund: { cents: 33787, at: "2027-01-05T15:00:00Z" },
        }),
      ],
      { unitCents: 29900, timeZone: TORONTO }
    );
    const lines = csv.split("\n");
    expect(lines[0]).toBe(
      '"Institution","Delegate name","Position title","Registration confirmed","Amount invoiced","Invoice","Refund issued","Refund date"'
    );
    expect(lines[1]).toBe('"Keyano College","Pat Buyer","Store Manager","2026-11-30","299.00","CSC-0042","",""');
    expect(lines[2]).toBe('"UVic","Sam","","2027-01-05","299.00","CSC-0043","337.87","2027-01-05"');
    expect(lines[3]).toBe('"Running total: 2 Supported Registrations","","","","598.00","","",""');
  });

  it("says a refund with no Stripe amount was issued by hand", () => {
    const csv = cancollReportCsv([row({ refund: { cents: null, at: "2027-01-05T15:00:00Z" } })], {
      unitCents: 29900,
      timeZone: TORONTO,
    });
    expect(csv.split("\n")[1]).toContain('"Issued by hand","2027-01-05"');
  });

  it("shows no amount for a registration no invoice has billed", () => {
    const csv = cancollReportCsv([row({})], { unitCents: 29900, timeZone: TORONTO });
    expect(csv.split("\n")[1]).toBe('"Keyano College","Pat Buyer","Store Manager","2026-11-14","","","",""');
  });

  it("an invoice's report lists its own lines and totals everything billed so far", () => {
    const earlier = row({ seatId: "s0", invoiceId: "inv-1", invoiceNumber: "CSC-0042" });
    const mine = row({ seatId: "s1", invoiceId: "inv-2", invoiceNumber: "CSC-0043" });
    const lines = cancollReportCsv([mine], { unitCents: 29900, timeZone: TORONTO }, [earlier, mine]).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('"Running total: 2 Supported Registrations","","","","598.00","","",""');
  });

  it("defuses a cell that a spreadsheet would read as a formula", () => {
    const csv = cancollReportCsv([row({ institution: "=HYPERLINK(1)" })], { unitCents: 29900, timeZone: TORONTO });
    expect(csv.split("\n")[1].startsWith(`"'=HYPERLINK(1)"`)).toBe(true);
  });

  it("dates by the conference's calendar, not UTC", () => {
    expect(dayInZone("2026-12-01T04:30:00Z", TORONTO)).toBe("2026-11-30");
  });
});

/**
 * A paid registration switched to CANCOLL keeps the date the school registered,
 * and shows a refund only once it has been paid. On 2026-12-01 ten schools had
 * been switched that morning and none refunded; the report called all ten
 * refunded, and dated them the day of the switch.
 */
describe("a paid seat switched to CANCOLL", () => {
  const OFFER = "offer-1";
  const seat = (seatId: string, holderName = "Sandy  Nemeth") => ({
    seatId,
    entityId: OFFER,
    organizationId: "o1",
    holderPersonId: "p1",
    holderContactId: null,
    holderName,
    seatedAt: "2026-10-30T19:02:00Z",
  });

  async function rowsWith(conversion: { refunded_at: string | null } | null) {
    loadSeatHoldings.mockResolvedValue({ seats: [seat("s1")] });
    const fake = makeFakeDb({
      conference_entities: [{ data: [{ id: OFFER, attributes: { funded_by: "cancoll", funds_offer_id: "offer-0" }, qbo_item_id: "74" }] }],
      conference_instances: [{ data: { name: "Conf", timezone: TORONTO, stripe_tax_rate_id: "t", qbo_tax_code_ref: "13" } }],
      organizations: [{ data: [{ id: "o1", name: "University of Manitoba", is_test: false }] }],
      conference_funded_conversions: [
        { data: conversion ? [{ seat_id: "s1", refund_cents: 33787, refunded_at: conversion.refunded_at }] : [] },
      ],
      invoices: [{ data: [] }],
    });
    const billing = await loadCancollBilling(fake.db as never, "conf");
    return billing!.rows;
  }

  it("keeps the day the school registered, and no refund until one is paid", async () => {
    const [r] = await rowsWith({ refunded_at: null });
    expect(r).toMatchObject({ confirmedAt: "2026-10-30T19:02:00Z", refund: null });
  });

  it("shows the refund on the day it was paid", async () => {
    const [r] = await rowsWith({ refunded_at: "2027-01-05T15:00:00Z" });
    expect(r.confirmedAt).toBe("2026-10-30T19:02:00Z");
    expect(r.refund).toEqual({ cents: 33787, at: "2027-01-05T15:00:00Z" });
  });

  it("an ordinary funded seat is confirmed when it was issued, with no refund", async () => {
    const [r] = await rowsWith(null);
    expect(r).toMatchObject({ confirmedAt: "2026-10-30T19:02:00Z", refund: null, delegateName: "Sandy Nemeth" });
  });
});
