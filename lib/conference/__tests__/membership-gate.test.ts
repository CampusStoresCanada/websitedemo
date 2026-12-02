import { describe, expect, it } from "vitest";
import { membershipCoversConference, tierCarriesMembership } from "../membership-gate";
import { resolveConferenceTier } from "@/lib/policy/engine";

describe("who a booth's membership renewal applies to", () => {
  it("members and partners carry a membership a booth can renew", () => {
    expect(tierCarriesMembership("member")).toBe(true);
    expect(tierCarriesMembership("partner")).toBe(true);
  });

  it("CSC's own staff organisation does not: it is the association, not a member of it", () => {
    // The booth page told CSC staff a booth would renew CSC's membership for
    // $600. The organisation is type Staff, with no membership at all.
    expect(tierCarriesMembership(resolveConferenceTier("Staff", []))).toBe(false);
  });

  it("nor does a buyer with no membership programme", () => {
    expect(tierCarriesMembership(resolveConferenceTier("Non-Member", []))).toBe(false);
    expect(tierCarriesMembership(resolveConferenceTier(null, []))).toBe(false);
  });
});

describe("does a membership cover the conference", () => {
  it("covers it when it runs to the last day or later", () => {
    expect(membershipCoversConference("2027-08-31", "2027-02-04")).toBe(true);
    expect(membershipCoversConference("2027-02-04", "2027-02-04")).toBe(true);
  });

  it("does not when it ends first, or there is none", () => {
    expect(membershipCoversConference("2026-08-31", "2027-02-04")).toBe(false);
    expect(membershipCoversConference(null, "2027-02-04")).toBe(false);
  });
});
