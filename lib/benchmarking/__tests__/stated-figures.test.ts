import { describe, it, expect } from "vitest";
import { buildStatedFigures, newestStated, type StatedNoteRow } from "../stated-figures";
import { buildCut, type BenchmarkingRow } from "../comparison";
import { trueValueFor } from "../trace";
import type { StatementParts } from "../financial-lines";

/**
 * A store saying "that is not our figure" is told its number runs beside ours.
 * These pin the two ways that goes wrong: showing it to somebody who may not
 * see it, and showing a figure the store has since replaced.
 */

const line = (over: Record<string, unknown> = {}) => ({
  id: "l",
  subcategory: null,
  retailSales: 1_000_000,
  onlineSales: 500_000,
  grossMarginPct: 30,
  inventoryOpen: 200_000,
  inventoryClose: 150_000,
  unitsSold: null,
  unitsAvailable: null,
  ...over,
});

/** $1,500,000 in sales at 30%: gross margin 450,000, less 400,000 in expenses. */
function parts(pct = 30): StatementParts {
  return {
    gmCategories: [
      {
        id: "c",
        department: "Apparel",
        splitBySubcategory: false,
        buyerContactIds: [],
        locations: [],
        lines: [line({ grossMarginPct: pct })],
      },
    ] as unknown as StatementParts["gmCategories"],
    cmCategories: [],
    otherIncome: [],
    otherExpenses: [],
    formData: { expense_hr: 400_000 },
  };
}

function note(over: Partial<StatedNoteRow> = {}): StatedNoteRow {
  return {
    id: "n1",
    organization_id: "peer",
    field_name: "gross_margin",
    note: "Matches our ledger.",
    stated_value: 387_520,
    status: "published",
    created_at: "2026-11-25T19:00:00+00:00",
    ...over,
  };
}

const build = (notes: StatedNoteRow[], named: string[] = ["peer"], viewer = "me") =>
  buildStatedFigures({
    notes,
    statementByOrg: new Map([
      ["me", parts()],
      ["peer", parts()],
    ]),
    nameById: new Map([
      ["me", "My store"],
      ["peer", "Peer store"],
    ]),
    viewerOrgId: viewer,
    namedPeerIds: new Set(named),
  });

describe("who may see a stated figure", () => {
  it("shows a named peer's published figure beside ours", () => {
    const [f] = build([note()]).peers;
    expect(f.stated).toBe(387_520);
    expect(f.label).toBe("Gross margin");
    expect(f.note).toBe("Matches our ledger.");
    // Ours carries this reader's mark, which is tens of dollars at most.
    expect(Math.abs(f.ours! - 450_000)).toBeLessThanOrEqual(60);
  });

  it.each(["secretary_review", "respondent_review", "private", "draft"])(
    "never shows a peer's figure that is still %s",
    (status) => {
      expect(build([note({ status })]).peers).toEqual([]);
    },
  );

  it("never shows a peer this reader may not see named", () => {
    expect(build([note()], []).peers).toEqual([]);
  });

  it("shows a store its own figure before anyone publishes it, unmarked", () => {
    const { own, peers } = build([note({ organization_id: "me", status: "secretary_review" })]);
    expect(peers).toEqual([]);
    expect(own[0].published).toBe(false);
    expect(own[0].ours).toBe(450_000);
  });

  it("carries the lead's reason when it ran without the store's answer", () => {
    const [f] = build([
      note({ published_on_override: true, override_reason: "Asked twice, no reply." }),
    ]).peers;
    expect(f.overrideReason).toBe("Asked twice, no reply.");
  });
});

describe("which figure a store means", () => {
  it("takes the newest for each line", () => {
    const rows = [
      note({ id: "new", stated_value: 2, created_at: "2026-11-25T20:19:42.09897+00:00" }),
      note({ id: "old", stated_value: 1, created_at: "2026-11-25T19:43:08.083767+00:00" }),
    ];
    expect(newestStated(rows).map((r) => r.id)).toEqual(["new"]);
    expect(newestStated([...rows].reverse()).map((r) => r.id)).toEqual(["new"]);
  });

  it("compares times, not text", () => {
    const rows = [
      note({ id: "earlier", created_at: "2026-11-25T20:19:42+00:00" }),
      note({ id: "later", created_at: "2026-11-25T20:19:42.9+00:00" }),
    ];
    expect(newestStated(rows)[0].id).toBe("later");
    expect(newestStated([...rows].reverse())[0].id).toBe("later");
  });

  it("hides a published figure the store has replaced with an unpublished one", () => {
    expect(
      build([
        note({ id: "old" }),
        note({ id: "new", status: "secretary_review", created_at: "2026-11-30T00:00:00+00:00" }),
      ]).peers,
    ).toEqual([]);
  });

  it("drops a figure that now agrees with ours", () => {
    expect(build([note({ stated_value: 450_000.4 })]).peers).toEqual([]);
  });

  it("keeps a figure for a line we could not work out at all", () => {
    const out = buildStatedFigures({
      notes: [note({ organization_id: "me", status: "secretary_review" })],
      statementByOrg: new Map([["me", parts(0)]]),
      nameById: new Map(),
      viewerOrgId: "me",
      namedPeerIds: new Set(),
    });
    expect(out.own[0].ours).toBeNull();
    expect(out.own[0].stated).toBe(387_520);
  });

  it("reads numbers the database hands back as text", () => {
    expect(build([note({ stated_value: "-188679.79" })]).peers[0].stated).toBe(-188_679.79);
  });

  it("ignores a note that is not against a calculated line", () => {
    expect(build([note({ field_name: "enrollment_fte" })]).peers).toEqual([]);
  });
});

describe("FY2026 on the comparison page", () => {
  // The real FY2026 shape: the row itself carries no sales, margin or inventory.
  const rows = ["me", "b", "c", "d"].map(
    (id) =>
      ({ organization_id: id, disclosure_level: "full", enrollment_fte: 10_000 }) as BenchmarkingRow,
  );
  const cut = (statementByOrg?: Map<string, StatementParts>) =>
    buildCut({
      key: "all",
      label: "All",
      bucket: "4 stores",
      rows,
      nameById: new Map(rows.map((r) => [r.organization_id, r.organization_id])),
      statementByOrg,
      viewerOrgId: "me",
    });
  const of = (c: ReturnType<typeof cut>, key: string) => c.metrics.find((m) => m.key === key)!;

  it("has nothing to show from the row alone", () => {
    expect(of(cut(), "revenue").yours).toBeNull();
  });

  it("reads the category rows", () => {
    const c = cut(new Map(rows.map((r) => [r.organization_id, parts()])));
    expect(of(c, "revenue").yours).toBe(1_500_000);
    expect(of(c, "revenue").median).toBe(1_500_000);
    expect(of(c, "gross_margin_pct").yours).toBe(30);
    expect(of(c, "net_margin_pct").yours).toBeCloseTo(3.333, 2);
    expect(c.named).toHaveLength(3);
    expect(c.named[0].values.gross_margin_pct).toBe(30);
  });

  it("gives the leak trace the same figures the report showed", () => {
    expect(trueValueFor(rows[0], "revenue", null, parts())).toBe(1_500_000);
    expect(trueValueFor(rows[0], "statement.gross_margin", null, parts())).toBe(450_000);
  });
});
