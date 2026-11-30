import { describe, expect, it } from "vitest";
import { expandOffer, offerGrants, resolveAccess, accessibleThings, admittedDates, summarizeAgenda } from "../entity-commerce";
import { indexById } from "../entity-graph";
import type { BuildEntity, EntityRefView } from "../../actions/conference-entities";

function thing(p: Partial<BuildEntity> & { id: string; kind: string; name: string }): BuildEntity {
  return { isForSale: false, priceCents: null, currency: "CAD", attributes: {}, needsDefinition: false, inventory: null, tierPrices: {}, qboItemId: null, salesWindow: null, refs: [], ...p };
}
const ref = (toEntityId: string, toName: string, toKind: string, role: string, quantity: number | null = null): EntityRefView =>
  ({ toEntityId, toName, toKind, role, quantity });

// The Booth scenario: a Booth includes equipment + sellable registrations/ticket;
// each registration is involved_in the Trade Show and includes a Day.
function boothWorld() {
  const day = thing({ id: "day", kind: "day", name: "Wed" });
  const tradeShow = thing({ id: "ts", kind: "session", name: "Trade Show" });
  const reg = thing({
    id: "reg", kind: "registration", name: "Exhibitor Reg", isForSale: true, priceCents: 0,
    refs: [ref("ts", "Trade Show", "session", "involved_in"), ref("day", "Wed", "day", "includes", 1)],
  });
  const networking = thing({ id: "net", kind: "ticket", name: "Networking", isForSale: true, priceCents: 5000 });
  const table = thing({ id: "tbl", kind: "equipment", name: "Table" });
  const chair = thing({ id: "chr", kind: "equipment", name: "Chair" });
  const booth = thing({
    id: "booth", kind: "booth", name: "Standard Booth", isForSale: true, priceCents: 250000,
    refs: [
      ref("tbl", "Table", "equipment", "includes", 1),
      ref("chr", "Chair", "equipment", "includes", 2),
      ref("reg", "Exhibitor Reg", "registration", "includes", 4),
      ref("net", "Networking", "ticket", "includes", 1),
    ],
  });
  return indexById([day, tradeShow, reg, networking, table, chair, booth]);
}

describe("expandOffer — minting what an Offer grants", () => {
  it("expands a Booth into its included things, with quantities", () => {
    const m = expandOffer("booth", boothWorld(), 1);
    expect(m.get("tbl")).toBe(1);
    expect(m.get("chr")).toBe(2);
    expect(m.get("reg")).toBe(4);
    expect(m.get("net")).toBe(1);
  });

  it("multiplies quantity down nested edges (4 regs each include a day → 4 days)", () => {
    const m = expandOffer("booth", boothWorld(), 1);
    expect(m.get("day")).toBe(4);
  });

  it("multiplies by purchase quantity (2 booths → 8 registrations)", () => {
    const m = expandOffer("booth", boothWorld(), 2);
    expect(m.get("reg")).toBe(8);
    expect(m.get("day")).toBe(8);
  });

  it("sums a diamond across paths instead of visiting once", () => {
    const d = thing({ id: "d", kind: "x", name: "D" });
    const b = thing({ id: "b", kind: "x", name: "B", refs: [ref("d", "D", "x", "includes", 3)] });
    const c = thing({ id: "c", kind: "x", name: "C", refs: [ref("d", "D", "x", "includes", 1)] });
    const a = thing({ id: "a", kind: "x", name: "A", refs: [ref("b", "B", "x", "includes", 2), ref("c", "C", "x", "includes", 1)] });
    // D via B: 2*3=6; via C: 1*1=1 → 7
    expect(expandOffer("a", indexById([a, b, c, d]), 1).get("d")).toBe(7);
  });

  it("offerGrants drops the offer itself and names the rest", () => {
    const grants = offerGrants("booth", boothWorld(), 1);
    expect(grants.some((g) => g.entityId === "booth")).toBe(false);
    expect(grants.find((g) => g.entityId === "reg")?.quantity).toBe(4);
  });
});

describe("resolveAccess — the bundling rule, generalized", () => {
  it("a holder of an Exhibitor Reg can get into the Trade Show (involved_in) and the Day (includes)", () => {
    const access = resolveAccess(["reg"], boothWorld());
    expect(access.has("ts")).toBe(true);
    expect(access.has("day")).toBe(true);
  });

  it("the non-member 'bankruptcy' scenario: a reg minted inside a booth still grants Trade Show access", () => {
    const byId = boothWorld();
    // Jordan, a non-member, holds one registration that came bundled in a booth.
    const things = accessibleThings(["reg"], byId);
    expect(things.map((t) => t.name)).toContain("Trade Show");
  });

  it("holding nothing grants nothing", () => {
    expect(accessibleThings([], boothWorld())).toHaveLength(0);
  });

  it("an instance inherits its type's involvement (resolves through instance_of)", () => {
    const ts = thing({ id: "ts", kind: "session", name: "Trade Show" });
    const type = thing({ id: "booth", kind: "booth", name: "Booth", refs: [ref("ts", "Trade Show", "session", "involved_in")] });
    const inst = thing({ id: "b601", kind: "booth", name: "Booth 601", refs: [ref("booth", "Booth", "booth", "instance_of")] });
    expect(resolveAccess(["b601"], indexById([ts, type, inst])).has("ts")).toBe(true);
  });
});

/**
 * ⛔ The check-in rule: the dates someone may be on site. Days they are granted,
 * PLUS the `when` day of every session and event they are granted — including
 * one they hold outright. Counting days alone let a Thursday-only Big Ideas
 * pass in any day and turned exhibitor staff away on Tuesday (2026-10-19).
 */
describe("admittedDates — the dates a badge is good for at check-in", () => {
  function conferenceWorld() {
    const tue = thing({ id: "tue", kind: "day", name: "Tue, Feb 2", attributes: { date: "2027-02-02" } });
    const wed = thing({ id: "wed", kind: "day", name: "Wed, Feb 3", attributes: { date: "2027-02-03" } });
    const thu = thing({ id: "thu", kind: "day", name: "Thu, Feb 4", attributes: { date: "2027-02-04" } });
    const bigIdeas = thing({ id: "bi", kind: "session", name: "Big Ideas Day", refs: [ref("thu", "Thu, Feb 4", "day", "when")] });
    const meetings = thing({ id: "mtg", kind: "session", name: "Get Organized", refs: [ref("tue", "Tue, Feb 2", "day", "when")] });
    const offsite = thing({ id: "off", kind: "event", name: "Wednesday Offsite", refs: [ref("wed", "Wed, Feb 3", "day", "when")] });
    const biPass = thing({ id: "bipass", kind: "registration", name: "Big Ideas Day pass", refs: [ref("bi", "Big Ideas Day", "session", "involved_in")] });
    const exhibitor = thing({
      id: "exh", kind: "registration", name: "Exhibitor Staff",
      refs: [
        ref("wed", "Wed, Feb 3", "day", "includes", 1),
        ref("thu", "Thu, Feb 4", "day", "includes", 1),
        ref("mtg", "Get Organized", "session", "involved_in"),
      ],
    });
    return indexById([tue, wed, thu, bigIdeas, meetings, offsite, biPass, exhibitor]);
  }

  it("gives a session-only pass the day its session is on", () => {
    expect(admittedDates("bipass", conferenceWorld())).toEqual(["2027-02-04"]);
  });

  it("adds the day of a session to the days a registration already grants", () => {
    expect(admittedDates("exh", conferenceWorld())).toEqual(["2027-02-02", "2027-02-03", "2027-02-04"]);
  });

  it("counts an event held outright, with no registration", () => {
    expect(admittedDates("off", conferenceWorld())).toEqual(["2027-02-03"]);
  });

  it("merges everything a person holds", () => {
    expect(admittedDates(["bipass", "off"], conferenceWorld())).toEqual(["2027-02-03", "2027-02-04"]);
  });
});

describe("summarizeAgenda — what a badge back prints", () => {
  const day = thing({ id: "mon", kind: "day", name: "Mon, Feb 1", attributes: { date: "2027-02-01" } });
  const reception = thing({
    id: "meet", kind: "event", name: "Meet & Greet Reception", attributes: { start_time: "18:00" },
    refs: [ref("mon", "Mon, Feb 1", "day", "when")],
  });
  const reg = thing({ id: "full", kind: "registration", name: "Full", refs: [ref("meet", "Meet & Greet Reception", "event", "includes", 1)] });
  const booth = thing({ id: "staff", kind: "registration", name: "Booth staff" });
  const byId = indexById([day, reception, reg, booth]);

  it("keeps an event the registration includes when the person holds its seat directly", () => {
    const names = summarizeAgenda(["full", "meet"], byId).map((i) => i.name);
    expect(names).toEqual(["Meet & Greet Reception"]);
  });

  it("prints a place held on its own, beside a registration that doesn't include it", () => {
    expect(summarizeAgenda(["staff", "meet"], byId).map((i) => i.name)).toEqual(["Meet & Greet Reception"]);
    expect(summarizeAgenda(["staff"], byId)).toEqual([]);
  });

  it("never prints the registration itself", () => {
    expect(summarizeAgenda("full", byId).map((i) => i.id)).toEqual(["meet"]);
  });
});
