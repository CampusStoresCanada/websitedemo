import { describe, expect, it } from "vitest";
import {
  formatMargin,
  hotProductGaps,
  parseMarginPercent,
  parsePriceCents,
  runningOrder,
  showcaseDay,
  showcaseTime,
  tagList,
  type HotProductAnswers,
  type Orderable,
} from "../rules";

const CLOSE = "2027-01-16T07:00:00Z";
const entry = (id: string, over: Partial<Orderable> = {}): Orderable => ({
  id,
  organizationId: `org-${id}`,
  signedUpAt: "2026-12-08T15:00:00Z",
  completedAt: "2026-12-10T15:00:00Z",
  withdrawnAt: null,
  ...over,
});
const ids = (entries: Orderable[]) => runningOrder(entries, CLOSE).map((s) => s.entry.id);

const FULL: HotProductAnswers = {
  presenterName: "Sam",
  productName: "Hoodie",
  photoPath: "x/y.jpg",
  vendorOrganizationId: "v1",
  vendorName: null,
  priceCents: 5995,
  marginPercent: 50,
  whyHot: "Sold out in a week.",
};

describe("running order", () => {
  it("goes in the order people finish, not the order they sign up", () => {
    expect(
      ids([
        entry("a", { signedUpAt: "2026-12-07T00:00:00Z", completedAt: "2026-12-20T00:00:00Z" }),
        entry("b", { signedUpAt: "2026-12-09T00:00:00Z", completedAt: "2026-12-10T00:00:00Z" }),
      ])
    ).toEqual(["b", "a"]);
  });

  it("sends anyone not finished to the end, after the ones who finished late", () => {
    expect(
      ids([
        entry("unfinished", { signedUpAt: "2026-12-01T00:00:00Z", completedAt: null }),
        entry("late", { completedAt: "2027-01-18T00:00:00Z" }),
        entry("on-time", { completedAt: "2027-01-15T00:00:00Z" }),
      ])
    ).toEqual(["on-time", "late", "unfinished"]);
  });

  it("treats the last minute of the last day as on time and the boundary as late", () => {
    const order = runningOrder(
      [entry("edge", { completedAt: CLOSE }), entry("just", { completedAt: "2027-01-16T06:59:59Z" })],
      CLOSE
    );
    expect(order.map((s) => [s.entry.id, s.reason])).toEqual([
      ["just", "on_time"],
      ["edge", "late"],
    ]);
  });

  it("gives every school a turn before anyone gets two", () => {
    const order = runningOrder(
      [
        entry("a1", { organizationId: "A", completedAt: "2026-12-10T00:00:00Z" }),
        entry("a2", { organizationId: "A", completedAt: "2026-12-11T00:00:00Z" }),
        entry("b1", { organizationId: "B", completedAt: null }),
      ],
      CLOSE
    );
    expect(order.map((s) => [s.entry.id, s.reason])).toEqual([
      ["a1", "on_time"],
      ["b1", "unfinished"],
      ["a2", "second_product"],
    ]);
  });

  it("never lets a school's unfinished draft push back the product it finished", () => {
    expect(
      ids([
        entry("draft", { organizationId: "A", signedUpAt: "2026-12-01T00:00:00Z", completedAt: null }),
        entry("done", { organizationId: "A", completedAt: "2026-12-12T00:00:00Z" }),
        entry("other", { completedAt: "2026-12-11T00:00:00Z" }),
      ])
    ).toEqual(["other", "done", "draft"]);
  });

  it("leaves out withdrawn products and numbers the rest without a gap", () => {
    const order = runningOrder(
      [entry("gone", { withdrawnAt: "2026-12-12T00:00:00Z" }), entry("a"), entry("b")],
      CLOSE
    );
    expect(order.map((s) => s.position)).toEqual([1, 2]);
  });
});

describe("what is still needed", () => {
  it("is nothing when every question is answered", () => {
    expect(hotProductGaps(FULL)).toEqual([]);
  });
  it("takes a typed vendor in place of an exhibitor", () => {
    expect(hotProductGaps({ ...FULL, vendorOrganizationId: null, vendorName: "Jabco" })).toEqual([]);
    expect(hotProductGaps({ ...FULL, vendorOrganizationId: null, vendorName: " " })).toEqual(["vendor"]);
  });
  it("counts a zero margin as an answer", () => {
    expect(hotProductGaps({ ...FULL, marginPercent: 0 })).toEqual([]);
  });
});

describe("prices and margins", () => {
  it.each([["$39.95", 3995], ["39.95", 3995], ["1,200", 120000], ["25", 2500]])("reads %s", (text, cents) => {
    expect(parsePriceCents(text)).toBe(cents);
  });
  it.each(["", "free", "0", "39.955", "varies"])("refuses %s as a price", (text) => {
    expect(parsePriceCents(text)).toBeNull();
  });
  it.each([["50", 50], ["52.44%", 52.44], ["1.4 %", 1.4], ["-5", -5]])("reads margin %s", (text, value) => {
    expect(parseMarginPercent(text)).toBe(value);
  });
  it.each(["", "half", "120"])("refuses %s as a margin", (text) => {
    expect(parseMarginPercent(text)).toBeNull();
  });
  it("drops a trailing zero", () => {
    expect(formatMargin(50)).toBe("50%");
    expect(formatMargin(52.44)).toBe("52.4%");
  });
});

describe("tags", () => {
  const exhibitors = [
    { organizationId: "lago", name: "Lago Apparel", booths: ["503"] },
    { organizationId: "pk", name: "Patrick King", booths: ["105"] },
  ];
  const product = (id: string, over: object) => ({
    id,
    productName: "Hoodie",
    schoolName: "Guelph",
    vendorOrganizationId: null,
    vendorName: null,
    withdrawnAt: null,
    ...over,
  });

  it("counts one tag per product, by booth, and sets typed names apart", () => {
    const list = tagList(
      [
        product("1", { vendorOrganizationId: "lago" }),
        product("2", { vendorOrganizationId: "lago", productName: "Fleece", schoolName: "Capilano" }),
        product("3", { vendorOrganizationId: "pk", productName: "Blanket" }),
        product("4", { vendorName: "Jabco" }),
        product("5", { vendorName: "jabco " }),
        product("6", { vendorOrganizationId: "pk", withdrawnAt: "2026-12-12T00:00:00Z" }),
        product("7", {}),
      ],
      exhibitors
    );
    expect(list.atBooths.map((l) => [l.vendor, l.booths[0], l.tags])).toEqual([
      ["Patrick King", "105", 1],
      ["Lago Apparel", "503", 2],
    ]);
    expect(list.elsewhere.map((l) => [l.vendor, l.tags])).toEqual([["Jabco", 2]]);
    expect(list.total).toBe(3);
  });
});

describe("saying when", () => {
  it("names the day and noon in Eastern time", () => {
    expect(showcaseDay("2027-01-20T17:00:00Z")).toBe("Wednesday, January 20");
    expect(showcaseTime("2027-01-20T17:00:00Z")).toBe("noon Eastern");
    expect(showcaseTime("2027-01-20T18:30:00Z")).toBe("1:30 PM Eastern");
  });
});
