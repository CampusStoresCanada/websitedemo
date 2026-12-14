import { describe, expect, it, vi } from "vitest";

/**
 * The company signs the Exhibitor & Booth Agreement, and only its own admin can
 * sign for it.
 *
 * Until 2026-11-24 the checklist's agreements check read only what each
 * attendee owed (role "assignee"), so the Exhibitor Agreement, accept_by
 * "buyer", was never checked although the task asked partners to sign it. The
 * fix counts the company's documents too, and counts an acceptance only from a
 * current org admin of that organisation: an attendee is a person, not the
 * company, and CSC staff can open every org's page.
 */

vi.mock("@/lib/policy/engine", () => ({
  getProgramsConfig: async () => ({}),
  resolveConferenceTier: (type: string | null) => (type === "Vendor Partner" ? "partner" : "member"),
}));
vi.mock("@/lib/conference/seats", () => ({ loadSeatHoldings: async () => ({ seats: [] }) }));

import {
  computeOrgLegalCompleteness,
  orgAgreementsOwed,
  orgCompanyAgreementsOwed,
} from "@/lib/conference/legal-acceptance";

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      let rows = [...(tables[table] ?? [])];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {};
      b.select = () => b;
      b.eq = (col: string, val: unknown) => ((rows = rows.filter((r) => r[col] === val)), b);
      b.in = (col: string, vals: unknown[]) => ((rows = rows.filter((r) => vals.includes(r[col]))), b);
      b.lte = (col: string, val: string) => ((rows = rows.filter((r) => String(r[col]) <= val)), b);
      b.or = () => b; // the in-force link rule; every link here is in force
      b.order = () => b;
      b.limit = () => b;
      b.maybeSingle = () => Promise.resolve({ data: rows[0] ?? null, error: null });
      b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows, error: null }).then(res, rej);
      return b;
    },
  };
}

const CONF = "conf";
const base = (acceptances: Row[], admins: Row[] = [
  { organization_id: "partner", user_id: "admin-1", role: "org_admin", status: "active" },
  { organization_id: "partner", user_id: "staff-1", role: "member", status: "active" },
]) => ({
  organizations: [
    { id: "partner", type: "Vendor Partner" },
    { id: "member", type: "Member" },
  ],
  conference_entities: [
    { id: "pol-exh", conference_id: CONF, kind: "policy", attributes: { accept_by: "buyer" } },
    { id: "pol-tc", conference_id: CONF, kind: "policy", attributes: { accept_by: "both", applies_to_all: true } },
    { id: "reg-exh", conference_id: CONF, kind: "registration", attributes: {} },
  ],
  conference_entity_refs: [
    { conference_id: CONF, role: "requires", from_entity_id: "reg-exh", to_entity_id: "pol-exh" },
  ],
  conference_legal_versions: [
    { id: "v-exh", conference_id: CONF, document_type: "exhibitor_agreement", policy_entity_id: "pol-exh", version: 1, effective_at: "2026-01-01" },
    { id: "v-tc", conference_id: CONF, document_type: "terms_and_conditions", policy_entity_id: "pol-tc", version: 1, effective_at: "2026-01-01" },
  ],
  entity_balances: [{ conference_id: CONF, organization_id: "partner", entity_id: "reg-exh" }],
  user_organizations: admins,
  legal_acceptances: acceptances,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const owed = (tables: Record<string, Row[]>, org: string) => orgCompanyAgreementsOwed(fakeDb(tables) as any, CONF, org);

describe("what the company signs", () => {
  it("asks a partner with a booth for the Exhibitor Agreement", async () => {
    expect(await owed(base([]), "partner")).toEqual(["v-exh"]);
  });

  it("is signed once the company's admin has accepted it", async () => {
    expect(await owed(base([{ user_id: "admin-1", legal_version_id: "v-exh" }]), "partner")).toEqual([]);
  });

  it("does not count an attendee's acceptance as the company signing", async () => {
    expect(await owed(base([{ user_id: "staff-1", legal_version_id: "v-exh" }]), "partner")).toEqual(["v-exh"]);
  });

  it("does not count someone who is not linked to the company at all (CSC staff)", async () => {
    expect(await owed(base([{ user_id: "csc-admin", legal_version_id: "v-exh" }]), "partner")).toEqual(["v-exh"]);
  });

  it("asks a member nothing: no booth, so no Exhibitor Agreement", async () => {
    expect(await owed(base([]), "member")).toEqual([]);
  });

  it("leaves Terms & Conditions to the attendees", async () => {
    // accept_by "both" and applies_to_all, yet unaccepted by anyone above and
    // never in the owed list. Counting it would reopen the task for members
    // whose admin is not attending.
    expect(await owed(base([{ user_id: "admin-1", legal_version_id: "v-exh" }]), "partner")).not.toContain("v-tc");
  });

  it("stays owed when the company has no admin to sign", async () => {
    expect(await owed(base([], []), "partner")).toEqual(["v-exh"]);
  });
});

/**
 * RAINS, 2026-12-14: the admin had accepted their own agreements, the company's
 * booth agreement was open, and the reminder named neither. A partner needs
 * both kinds done, and has to be told which kind is left.
 */
describe("both kinds, told apart", () => {
  const person = (id: string, user: string | null, extra: Row = {}) => ({
    id, conference_id: CONF, organization_id: "partner", user_id: user, canonical_person_id: null,
    display_name: `Person ${id}`, contact_email: null, assignment_status: "assigned", ...extra,
  });
  const left = (people: Row[], acceptances: Row[]) => {
    const tables = { ...base(acceptances), conference_people: people };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return orgAgreementsOwed(fakeDb(tables) as any, CONF, "partner");
  };
  const complete = (people: Row[], acceptances: Row[]) => {
    const tables = { ...base(acceptances), conference_people: people };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return computeOrgLegalCompleteness(fakeDb(tables) as any, CONF, "partner");
  };
  const COMPANY = { user_id: "admin-1", legal_version_id: "v-exh" };
  const OWN = { user_id: "admin-1", legal_version_id: "v-tc" };

  it("names only the company's when the admin's own are done", async () => {
    const owed = await left([person("a", "admin-1")], [OWN]);
    expect(owed).toEqual({ company: ["exhibitor_agreement"], people: [], nobodyNamed: false });
    expect(await complete([person("a", "admin-1")], [OWN])).toBe(false);
  });

  it("names only the person's when the company's is signed", async () => {
    const owed = await left([person("a", "admin-1")], [COMPANY]);
    expect(owed.company).toEqual([]);
    expect(owed.people).toEqual([{ name: "Person a", hasAccount: true, documentTypes: ["terms_and_conditions"] }]);
    expect(await complete([person("a", "admin-1")], [COMPANY])).toBe(false);
  });

  it("is finished only when both kinds are", async () => {
    expect(await complete([person("a", "admin-1")], [COMPANY, OWN])).toBe(true);
  });

  it("is not finished while nobody is named", async () => {
    expect((await left([], [COMPANY])).nobodyNamed).toBe(true);
    expect(await complete([], [COMPANY])).toBe(false);
  });

  it("never chases someone whose place was canceled", async () => {
    const people = [person("a", "admin-1"), person("b", "staff-1", { assignment_status: "canceled" })];
    expect((await left(people, [COMPANY, OWN])).people).toEqual([]);
  });

  it("says when someone has no account to accept with", async () => {
    expect((await left([person("a", null)], [COMPANY])).people[0].hasAccount).toBe(false);
  });
});
