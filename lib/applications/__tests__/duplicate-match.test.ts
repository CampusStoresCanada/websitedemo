import { describe, it, expect } from "vitest";
import { extractDomain, mergeOutcome } from "@/lib/applications/duplicate-match";

describe("extractDomain", () => {
  // The regression this guard exists for. A partner submitted "N/A" as their
  // website; the old parse reduced "https://N/A" to "n", which ran as
  // `website ilike '%n%'` and matched ~100 organizations — several of them
  // labelled "already has a paid invoice — approving may double-charge" —
  // burying the single real duplicate.
  it("returns null for placeholder website values rather than a matchable fragment", () => {
    for (const junk of ["https://N/A", "N/A", "n/a", "http://n/a", "none", "tbd", "-", "..."]) {
      expect(extractDomain(junk), `${junk} must not yield a domain`).toBeNull();
    }
  });

  it("never returns a value without a dot", () => {
    // A dotless value is what makes the substring ilike match everything.
    for (const input of ["n", "localhost", "http://localhost:3000", "intranet", "com"]) {
      expect(extractDomain(input)).toBeNull();
    }
  });

  it("extracts the domain from email addresses", () => {
    expect(extractDomain("catherine@agency1008.ca")).toBe("agency1008.ca");
    expect(extractDomain("Mohammed@PremiumUniforms.com")).toBe("premiumuniforms.com");
  });

  it("extracts the domain from URLs, dropping scheme, www, port, path and fragment", () => {
    expect(extractDomain("https://www.threadwallets.com")).toBe("threadwallets.com");
    expect(extractDomain("https://www.rains.com/path?x=1#frag")).toBe("rains.com");
    expect(extractDomain("http://spiritwearcanada.ca/")).toBe("spiritwearcanada.ca");
    expect(extractDomain("https://example.com:8443/x")).toBe("example.com");
  });

  it("keeps multi-label domains intact", () => {
    expect(extractDomain("shop.example.co.uk")).toBe("shop.example.co.uk");
  });

  it("tolerates a trailing dot and surrounding whitespace", () => {
    expect(extractDomain("  https://example.com.  ")).toBe("example.com");
  });

  it("returns null for empty and nullish input", () => {
    expect(extractDomain(null)).toBeNull();
    expect(extractDomain(undefined)).toBeNull();
    expect(extractDomain("")).toBeNull();
    expect(extractDomain("   ")).toBeNull();
  });
});

describe("mergeOutcome", () => {
  const TODAY = "2026-12-01";
  const partner = { name: "BMF", type: "Vendor Partner", membershipExpiresAt: null, fte: null };
  const member = { name: "Coast Mountain", type: "Member", membershipExpiresAt: null, fte: 1200 };
  const asPartner = { type: "partner" as const, prepaid: false };
  const asMember = { type: "member" as const, prepaid: false };

  it("brings back and bills a canceled org with no coverage", () => {
    expect(mergeOutcome({ ...partner, membershipStatus: "canceled" }, asPartner, TODAY).kind).toBe("revives");
    expect(mergeOutcome({ ...member, membershipStatus: "canceled" }, asMember, TODAY).kind).toBe("revives");
    expect(
      mergeOutcome(
        { ...partner, membershipStatus: "canceled", membershipExpiresAt: "2026-11-30" },
        asPartner,
        TODAY
      ).kind
    ).toBe("revives");
  });

  it("never bills a live membership, whatever its status", () => {
    for (const membershipStatus of ["applied", "approved", "active", "grace", "locked", "reactivated"]) {
      expect(mergeOutcome({ ...partner, membershipStatus }, asPartner, TODAY)).toEqual({ kind: "no_invoice" });
      // Not even refused over a missing FTE: nothing is being priced.
      expect(mergeOutcome({ ...member, fte: null, membershipStatus }, asMember, TODAY)).toEqual({
        kind: "no_invoice",
      });
    }
  });

  it("does not bill a canceled org whose paid coverage is still running, up to its last day", () => {
    for (const membershipExpiresAt of ["2027-08-31", TODAY]) {
      expect(
        mergeOutcome({ ...partner, membershipStatus: "canceled", membershipExpiresAt }, asPartner, TODAY)
      ).toEqual({ kind: "paid_through", through: membershipExpiresAt });
    }
  });

  it("settles a pre-paid application rather than billing it", () => {
    expect(
      mergeOutcome({ ...partner, membershipStatus: "canceled" }, { type: "partner", prepaid: true }, TODAY).kind
    ).toBe("settles_payment");
  });

  it("refuses a member with no FTE rather than billing the top tier, but not a partner", () => {
    for (const membershipStatus of ["canceled", null]) {
      const outcome = mergeOutcome({ ...member, fte: null, membershipStatus }, asMember, TODAY);
      expect(outcome.kind).toBe("blocked");
      expect(outcome.kind === "blocked" && outcome.reason).toMatch(/no Student FTE/);
      // The review screen offers the FTE field on this, and only this, refusal.
      expect(outcome.kind === "blocked" && outcome.needsFte).toBe(true);
    }
    expect(mergeOutcome({ ...partner, membershipStatus: "canceled" }, asPartner, TODAY).kind).toBe("revives");
  });

  it("refuses to bill a former member as a partner, or the reverse", () => {
    expect(mergeOutcome({ ...member, membershipStatus: "canceled" }, asPartner, TODAY).kind).toBe("blocked");
    expect(
      mergeOutcome({ ...partner, fte: 900, membershipStatus: "canceled" }, asMember, TODAY).kind
    ).toBe("blocked");
  });

  it("lets a former partner kept as a prospect come back", () => {
    expect(
      mergeOutcome({ ...partner, type: "Prospective Partner", membershipStatus: "canceled" }, asPartner, TODAY).kind
    ).toBe("revives");
  });
});
