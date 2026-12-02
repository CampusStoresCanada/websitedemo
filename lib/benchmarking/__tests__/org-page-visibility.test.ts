import { describe, it, expect } from "vitest";
import {
  resolveOrgPageBenchmarking,
  projectPeerRows,
  mayReceivePeerSet,
  resultsTierFor,
  yearsOpenTo,
} from "../org-page-visibility";
import { buildOrgPageFigures } from "../org-page-figures";
import type { StatementParts } from "../financial-lines";

/**
 * The costly failure is showing a store's net profit to someone who was never
 * entitled to it. Every rule below therefore fails CLOSED — the default when a
 * condition is unmet is aggregate, never detail.
 */

const base = {
  targetDisclosureLevel: "full" as string | null,
  viewerFiled: true,
  viewerDisclosureLevel: "full" as string | null,
  isOwnOrg: false,
  isStaff: false,
};

describe("the results ladder", () => {
  // What you get back is what you put in. One derivation, consumed by the org
  // page and /benchmarking/compare — both of which used to answer it themselves
  // and both of which had the bottom rung wrong in the same way.
  it("gives a non-participant nothing", () => {
    expect(resultsTierFor({ filed: false, disclosureLevel: null })).toBe("none");
    // Having filed in some OTHER year is not participation in this one; the
    // caller passes the standing for the year being shown.
    expect(resultsTierFor({ filed: false, disclosureLevel: "full" })).toBe("none");
  });

  it("gives an aggregate contributor aggregate results", () => {
    expect(resultsTierFor({ filed: true, disclosureLevel: "aggregate_only" })).toBe(
      "aggregate",
    );
  });

  it("gives a full participant full results", () => {
    expect(resultsTierFor({ filed: true, disclosureLevel: "full" })).toBe("full");
    // An unset level on a filed row is the column default, which is full.
    expect(resultsTierFor({ filed: true, disclosureLevel: null })).toBe("full");
  });
});

describe("reciprocity", () => {
  it("gives a member who has not filed NOTHING — not even the aggregate", () => {
    // The ladder: no filing → nothing, aggregate_only → aggregate, full → full.
    // This used to return "aggregate", which handed the group's figures to
    // stores contributing none of their own.
    const r = resolveOrgPageBenchmarking({ ...base, viewerFiled: false });
    expect(r.show).toBe("none");
  });

  it("says how to fix it rather than just refusing", () => {
    const r = resolveOrgPageBenchmarking({ ...base, viewerFiled: false });
    expect(r.show === "none" && r.reason).toMatch(/File this year's survey/);
  });

  it("shows detail to a member who filed", () => {
    expect(resolveOrgPageBenchmarking(base).show).toBe("detail");
  });
});

describe("the store's own choice", () => {
  it("withholds detail for a store that asked not to be named", () => {
    const r = resolveOrgPageBenchmarking({ ...base, targetDisclosureLevel: "aggregate_only" });
    expect(r.show).toBe("aggregate");
    // The point of the choice is that their figures still count.
    expect(r.show === "aggregate" && r.reason).toMatch(/still in the comparisons|in the comparisons/i);
  });

  it("still shows a store its OWN figures when it chose aggregate-only", () => {
    // The choice is about how others see them, never about hiding their own
    // numbers from themselves.
    const r = resolveOrgPageBenchmarking({
      ...base,
      targetDisclosureLevel: "aggregate_only",
      isOwnOrg: true,
    });
    expect(r.show).toBe("detail");
  });

  it("withholds others' detail from a store that withholds its own", () => {
    const r = resolveOrgPageBenchmarking({ ...base, viewerDisclosureLevel: "aggregate_only" });
    expect(r.show).toBe("aggregate");
    expect(r.show === "aggregate" && r.reason).toMatch(/both ways/);
  });
});

describe("staff", () => {
  it("see detail — they need the truth to do the job", () => {
    expect(
      resolveOrgPageBenchmarking({
        ...base,
        isStaff: true,
        viewerFiled: false,
        targetDisclosureLevel: "aggregate_only",
      }).show,
    ).toBe("detail");
  });
});

describe("failing closed", () => {
  it("treats an unknown disclosure value as named, not as a hole", () => {
    // Only the explicit opt-out withholds; a null means the store never chose,
    // which is the default of taking part fully.
    expect(resolveOrgPageBenchmarking({ ...base, targetDisclosureLevel: null }).show).toBe("detail");
  });

  it("withholds everything when the viewer has no org at all", () => {
    expect(
      resolveOrgPageBenchmarking({ ...base, viewerFiled: false, viewerDisclosureLevel: null }).show,
    ).toBe("none");
  });
});

/** $1,000,000 in store and $500,000 online, at one margin. */
function fy2026(row: Record<string, unknown>, pct: number | null): StatementParts {
  return {
    gmCategories: [
      {
        id: "c",
        department: "Apparel",
        splitBySubcategory: false,
        buyerContactIds: [],
        locations: [],
        lines: [
          {
            id: "l",
            subcategory: null,
            retailSales: 1_000_000,
            onlineSales: 500_000,
            grossMarginPct: pct,
            inventoryOpen: null,
            inventoryClose: null,
            unitsSold: null,
            unitsAvailable: null,
          },
        ],
      },
    ] as unknown as StatementParts["gmCategories"],
    cmCategories: [],
    otherIncome: [],
    otherExpenses: [],
    formData: row,
  };
}

describe("which years of other stores a viewer may read", () => {
  const released = [2026, 2025];

  it("keeps FY2026 from a store that last filed FY2025", () => {
    expect(yearsOpenTo(released, { isStaff: false, newestFiled: 2025 })).toEqual([2025]);
  });

  it("opens both to a store that filed FY2026", () => {
    expect(yearsOpenTo(released, { isStaff: false, newestFiled: 2026 })).toEqual([2026, 2025]);
  });

  it("opens nothing to a store that has never filed, on its own page or any other", () => {
    expect(yearsOpenTo(released, { isStaff: false, newestFiled: null })).toEqual([]);
  });

  it("opens everything to staff", () => {
    expect(yearsOpenTo(released, { isStaff: true, newestFiled: null })).toEqual(released);
  });
});

describe("the figures on a store's own page", () => {
  it("come from the category rows in FY2026", () => {
    const row = { id: "r1", fiscal_year: 2026, expense_hr: 300_000 };
    expect(buildOrgPageFigures(row, fy2026(row, 30))).toEqual({
      fromCategories: true,
      totalRevenue: 1_500_000,
      inStoreSales: 1_000_000,
      onlineSales: 500_000,
      otherIncome: 0,
      grossMargin: 450_000,
      costOfSales: 1_050_000,
      operatingExpenses: 300_000,
      bottomLine: 150_000,
      bottomLinePct: 10,
      departments: [{ label: "Apparel", sales: 1_500_000 }],
    });
  });

  it("come from the row before that", () => {
    const row = {
      id: "r0",
      fiscal_year: 2025,
      total_gross_sales_instore: 600_000,
      total_online_sales: 400_000,
      total_cogs: 700_000,
      net_profit: -50_000,
    };
    const parts: StatementParts = {
      gmCategories: [],
      cmCategories: [],
      otherIncome: [],
      otherExpenses: [],
      formData: row,
    };
    expect(buildOrgPageFigures(row, parts)).toMatchObject({
      fromCategories: false,
      totalRevenue: 1_000_000,
      bottomLine: -50_000,
      bottomLinePct: -5,
      departments: [],
    });
  });
});

describe("the projected peer row", () => {
  const rows = [
    {
      organization_id: "a",
      disclosure_level: "full",
      operations_mandate: "self-funded",
      net_profit: 100_000,
      marketing_spend: 9_999,
      sales_apparel: 12_345,
      organization: { id: "a", name: "Store A", slug: "store-a" },
    },
  ];

  it("carries every field the peer table actually renders", () => {
    // Derived from the component, not guessed: operations_mandate drives the
    // Mandate tab and its absence broke that tab silently.
    const [r] = projectPeerRows(rows, { nameThem: true, viewerOrgIds: [] });
    for (const f of [
      "organization_id",
      "enrollment_fte",
      "institution_type",
      "operations_mandate",
      "total_square_footage",
      "total_revenue",
      "online_pct",
      "gross_margin_pct",
      "hr_pct",
      "net_margin_pct",
    ]) {
      expect(Object.prototype.hasOwnProperty.call(r, f)).toBe(true);
    }
  });

  it("drops everything the table does not render", () => {
    const [r] = projectPeerRows(rows, { nameThem: true, viewerOrgIds: [] });
    for (const f of [
      "marketing_spend",
      "sales_apparel",
      // The raw books behind the ratios. They used to travel with every row.
      "total_gross_sales_instore",
      "total_online_sales",
      "total_cogs",
      "net_profit",
      "expense_hr",
    ]) {
      expect(r).not.toHaveProperty(f);
    }
  });

  it("works FY2025 out of its own columns, as the table always has", () => {
    const [r] = projectPeerRows(
      [
        {
          organization_id: "a",
          fiscal_year: 2025,
          total_gross_sales_instore: 600_000,
          total_online_sales: 400_000,
          total_cogs: 700_000,
          net_profit: 100_000,
          expense_hr: 200_000,
        },
      ],
      { nameThem: true, viewerOrgIds: [] },
    );
    expect(r).toMatchObject({
      total_revenue: 1_000_000,
      online_pct: 40,
      gross_margin_pct: 30,
      net_margin_pct: 10,
      hr_pct: 20,
    });
  });

  it("works FY2026 out of the category rows", () => {
    const filed = { id: "r1", organization_id: "a", fiscal_year: 2026, expense_hr: 300_000 };
    const [r] = projectPeerRows([filed], {
      nameThem: true,
      viewerOrgIds: [],
      statementById: new Map([["r1", fy2026(filed, 30)]]),
    });
    expect(r).toMatchObject({
      total_revenue: 1_500_000,
      gross_margin_pct: 30,
      net_margin_pct: 10,
      hr_pct: 20,
    });
    expect(r.online_pct).toBeCloseTo(33.33, 1);
  });

  it("leaves a margin nobody gave blank, not 100%", () => {
    const filed = { id: "r1", organization_id: "a", fiscal_year: 2026, expense_hr: 300_000 };
    const [r] = projectPeerRows([filed], {
      nameThem: true,
      viewerOrgIds: [],
      statementById: new Map([["r1", fy2026(filed, null)]]),
    });
    expect(r.total_revenue).toBe(1_500_000);
    expect(r.gross_margin_pct).toBeNull();
    expect(r.net_margin_pct).toBeNull();
  });

  it("strips names, and what stands in for them, when the viewer is not entitled to them", () => {
    // A store that chose not to be named, reading any page, its own included.
    const named = {
      ...rows[0],
      fiscal_year: 2025,
      enrollment_fte: 10_891,
      institution_type: "University",
      total_square_footage: 9_000,
      total_gross_sales_instore: 600_000,
      total_online_sales: 400_000,
      total_cogs: 700_000,
    };
    const [r] = projectPeerRows([named], { nameThem: false, viewerOrgIds: ["z"] });
    // The row survives, because the store still counts toward every figure,
    // but nothing on it says which store it is. Enrolment alone would.
    expect(r).toMatchObject({
      organization: null,
      organization_id: "unnamed-0",
      enrollment_fte: null,
      institution_type: null,
      operations_mandate: null,
      total_square_footage: null,
      total_revenue: null,
      gross_margin_pct: 30,
      online_pct: 40,
    });
  });

  it("still shows the unnamed viewer its own row in full", () => {
    const own = {
      ...rows[0],
      fiscal_year: 2025,
      enrollment_fte: 10_891,
      disclosure_level: "aggregate_only",
      total_gross_sales_instore: 600_000,
      total_online_sales: 400_000,
    };
    const [mine] = projectPeerRows([own], { nameThem: false, viewerOrgIds: ["a"] });
    expect(mine).toMatchObject({
      organization: { id: "a", name: "Store A" },
      organization_id: "a",
      enrollment_fte: 10_891,
      total_revenue: 1_000_000,
    });
  });

  it("keeps a store's own name even when it opted out to everyone else", () => {
    const optedOut = [{ ...rows[0], disclosure_level: "aggregate_only" }];
    const [mine] = projectPeerRows(optedOut, { nameThem: true, viewerOrgIds: ["a"] });
    const [theirs] = projectPeerRows(optedOut, { nameThem: true, viewerOrgIds: ["z"] });
    expect(mine.organization).not.toBeNull();
    expect(theirs.organization).toBeNull();
  });

  it("leaves nothing on an opted-out store's row that says which store it is", () => {
    const row = {
      ...rows[0],
      fiscal_year: 2025,
      enrollment_fte: 10_891,
      institution_type: "University",
      total_square_footage: 9_000,
      total_gross_sales_instore: 600_000,
      total_online_sales: 400_000,
      total_cogs: 700_000,
      disclosure_level: "aggregate_only",
    };
    const [theirs] = projectPeerRows([row], { nameThem: true, viewerOrgIds: ["z"] });
    expect(theirs).toMatchObject({
      organization: null,
      organization_id: "unnamed-0",
      enrollment_fte: null,
      institution_type: null,
      operations_mandate: null,
      total_square_footage: null,
      total_revenue: null,
      // Still counts toward the middle.
      gross_margin_pct: 30,
    });

    const [mine] = projectPeerRows([row], { nameThem: true, viewerOrgIds: ["a"] });
    expect(mine).toMatchObject({ organization_id: "a", enrollment_fte: 10_891, total_revenue: 1_000_000 });
  });
});

describe("who is inside the exchange at all", () => {
  it("gives a logged-out visitor nothing", () => {
    // The regression this exists to prevent: 39 stores' net profit, cost of
    // goods and payroll served as unattributed rows on a public page.
    expect(mayReceivePeerSet("public", [], false)).toBe(false);
    expect(mayReceivePeerSet(null, [], false)).toBe(false);
    expect(mayReceivePeerSet(undefined, [], false)).toBe(false);
  });

  it("gives an account with no organisation nothing", () => {
    // A login is not membership.
    expect(mayReceivePeerSet("member", [], false)).toBe(false);
  });

  it("gives a VENDOR PARTNER nothing, however logged in they are", () => {
    // The second regression, and the one the survey's own trust page had
    // already promised against: "it does not go to vendor partners in any
    // form". 295 accounts across 123 partner orgs were clearing the old gate
    // — an org id and a non-public level — and receiving the full financial
    // peer table for every filing store.
    //
    // A partner is attached to an org, is not public, and is not in the
    // exchange. That third fact is the only one that separates them.
    expect(mayReceivePeerSet("partner", ["partner-org-1"], false)).toBe(false);
    expect(mayReceivePeerSet("org_admin", ["partner-org-1"], false)).toBe(false);
  });

  it("admits a member store", () => {
    expect(mayReceivePeerSet("member", ["org-1"], true)).toBe(true);
    expect(mayReceivePeerSet("org_admin", ["org-1"], true)).toBe(true);
  });

  it("admits staff, who have no org of their own", () => {
    expect(mayReceivePeerSet("super_admin", [], false)).toBe(true);
    expect(mayReceivePeerSet("admin", [], false)).toBe(true);
  });

  it("never admits public even with a member org attached", () => {
    // Belt and braces: viewerLevel is downgraded to public when an org's
    // access has lapsed, and a lapsed member is outside the exchange.
    expect(mayReceivePeerSet("public", ["org-1"], true)).toBe(false);
  });
});
