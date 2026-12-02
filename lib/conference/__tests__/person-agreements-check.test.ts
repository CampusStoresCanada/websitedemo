import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * An attendee's own "Accept your conference agreements".
 *
 * Steve, 2026-12-02: for a member store the agreements are each attendee's to
 * accept, not the company's. The personal task names no single document, so
 * it means everything that person owes, by personOwedAgreements: the one rule
 * the check-in desk and the welcome page's gate already use.
 */

const owedByPerson: Record<string, number> = {};
const asked: string[] = [];

vi.mock("../legal-acceptance", () => ({
  computeOrgLegalCompleteness: async () => true,
  personOwedAgreements: async (_db: unknown, _conferenceId: string, personId: string) => {
    asked.push(personId);
    return Array.from({ length: owedByPerson[personId] ?? 0 }, (_, i) => ({ versionId: `v${i}`, documentType: "code_of_conduct", content: "" }));
  },
}));

const ROSTER = [
  { id: "p-clear", contact_id: "c-clear", canonical_person_id: null },
  { id: "p-owes", contact_id: null, canonical_person_id: "c-owes" },
  // One contact, two seats: owes on the second.
  { id: "p-two-a", contact_id: "c-two", canonical_person_id: null },
  { id: "p-two-b", contact_id: "c-two", canonical_person_id: null },
  // No contact at all: nobody to match the answer to.
  { id: "p-nobody", contact_id: null, canonical_person_id: null },
];

const db = {
  from: () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = { select: () => b, eq: () => b };
    b.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: ROSTER, error: null }).then(resolve);
    return b;
  },
};

beforeEach(() => {
  for (const key of Object.keys(owedByPerson)) delete owedByPerson[key];
  owedByPerson["p-owes"] = 2;
  owedByPerson["p-two-b"] = 1;
  asked.length = 0;
});

describe("the agreements as a whole (no document named)", () => {
  it("passes only the people who owe nothing", async () => {
    const { PERSON_CHECKS_BULK } = await import("../checklist-checks");
    const passing = await PERSON_CHECKS_BULK.legal_document_accepted!({ db: db as never, conferenceId: "conf", entityId: null });
    expect([...passing]).toEqual(["c-clear"]);
  });

  it("a contact with two seats passes only if neither owes anything", async () => {
    const { PERSON_CHECKS_BULK } = await import("../checklist-checks");
    const passing = await PERSON_CHECKS_BULK.legal_document_accepted!({ db: db as never, conferenceId: "conf", entityId: null });
    expect(passing.has("c-two")).toBe(false);
  });

  it("one attendee asking about themselves costs one person's reads, not the roster's", async () => {
    const { evaluatePersonChecklistTaskCheck } = await import("../checklist-checks");
    const done = await evaluatePersonChecklistTaskCheck(db as never, "legal_document_accepted", "conf", "c-clear", null);
    expect(done).toBe(true);
    expect(asked).toEqual(["p-clear"]);
  });
});

describe("where the item sends them", () => {
  it("the agreements as a whole go to the conference's welcome page", async () => {
    const { getPersonTaskDestination } = await import("../checklist-cta");
    expect(
      getPersonTaskDestination("legal_document_accepted", { conferenceYear: 2027, conferenceEdition: "99", namesDocument: false })
    ).toEqual({ label: "Read and accept", path: "/conference/2027/99/welcome" });
  });

  it("a single named document (the CANCOLL consent) is agreed in its own row, never sent to the welcome page", async () => {
    const { getPersonTaskDestination } = await import("../checklist-cta");
    expect(
      getPersonTaskDestination("legal_document_accepted", { conferenceYear: 2027, conferenceEdition: "99", namesDocument: true })
    ).toBeNull();
    expect(getPersonTaskDestination("legal_document_accepted")).toBeNull();
  });
});
