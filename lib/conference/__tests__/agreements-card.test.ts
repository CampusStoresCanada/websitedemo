import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("@/lib/comms/send", () => ({ createCampaign: vi.fn(), executeCampaignSend: vi.fn() }));
vi.mock("@/lib/comms/audience", () => ({ resolveAudience: async () => [] }));

import { describeAgreementsOwed } from "../checklist-engine";

/**
 * The agreements card names what is left and whose it is.
 *
 * It used to say "accept your conference agreements" and nothing else. RAINS'
 * admin had accepted all of their own, was told the same thing at every mark,
 * and reasonably wrote back that there was nothing left to do (2026-12-14).
 */
const text = (html: string | null) => (html ?? "").replace(/<br>/g, "\n").replace(/<[^>]+>/g, "");
const jason = { name: "Jason", hasAccount: true, documentTypes: ["code_of_conduct", "privacy_notice"] };

describe("the agreements card", () => {
  it("names the booth agreement, and says the personal ones are finished", () => {
    const out = text(describeAgreementsOwed({ company: ["exhibitor_agreement"], people: [], nobodyNamed: false }, "RAINS"));
    expect(out).toContain("Still to accept for RAINS:\nExhibitor &amp; Booth Agreement");
    expect(out).toContain("Everyone you have named so far has accepted their own.");
  });

  it("asks for both when both are open", () => {
    const out = text(describeAgreementsOwed({ company: ["exhibitor_agreement"], people: [jason], nobodyNamed: false }, "RAINS"));
    expect(out).toContain("Exhibitor &amp; Booth Agreement");
    expect(out).toContain("Jason: Vendor Code of Conduct, Privacy &amp; Recording Release");
    expect(out).not.toContain("has accepted their own");
  });

  it("does not mention a company agreement to someone who has none open", () => {
    const out = text(describeAgreementsOwed({ company: [], people: [jason], nobodyNamed: false }, "Store"));
    expect(out).not.toContain("Store");
    expect(out).toContain("Jason:");
  });

  it("says what is missing when nobody is named yet", () => {
    const out = text(describeAgreementsOwed({ company: [], people: [], nobodyNamed: true }, "Store"));
    expect(out).toContain("Nobody from your team is named");
  });

  it("escapes names, and has nothing to say when nothing is open", () => {
    const html = describeAgreementsOwed({ company: ["exhibitor_agreement"], people: [{ ...jason, name: "<b>J</b>" }], nobodyNamed: false }, "Cutter & Buck");
    expect(html).toContain("Cutter &amp; Buck");
    expect(html).toContain("&lt;b&gt;J&lt;/b&gt;");
    expect(describeAgreementsOwed({ company: [], people: [], nobodyNamed: false }, "Store")).toBeNull();
  });

  it("is what the real email puts in the card", () => {
    const source = readFileSync("lib/conference/checklist-engine.ts", "utf8");
    expect(source).toContain("description: agreementsLeft ?? task.description");
  });
});
