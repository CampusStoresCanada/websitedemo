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

import { orgCompanyAgreementsOwed } from "@/lib/conference/legal-acceptance";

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
