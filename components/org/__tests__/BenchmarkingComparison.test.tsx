import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { PeerRow } from "@/lib/benchmarking/org-page-visibility";

// The gate and the blur read the signed-in session. What this file pins is the
// table's own behaviour once the server has decided what it may carry.
vi.mock("@/components/ui/GreyBlur", () => ({
  ProtectedSection: ({ children }: { children: React.ReactNode }) => children,
  BlurredValue: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/presentation/figures", async (orig) => {
  const actual = (await orig()) as typeof import("@/lib/presentation/figures");
  return { ...actual, useFigureRedaction: () => actual.redactFigures(null, false) };
});

const { default: BenchmarkingComparison } = await import("../BenchmarkingComparison");

const row = (over: Partial<PeerRow>): PeerRow => ({
  organization_id: "x",
  fiscal_year: 2025,
  enrollment_fte: 12_000,
  institution_type: "University",
  operations_mandate: "self-funded",
  total_square_footage: 10_000,
  organization: { id: "x", name: "X", slug: "x" },
  total_revenue: 3_000_000,
  online_pct: 10,
  gross_margin_pct: 30,
  hr_pct: 20,
  net_margin_pct: 2,
  ...over,
});

// What projectPeerRows leaves of a store the viewer may not see named.
const unnamed = (i: number): PeerRow =>
  row({
    organization_id: `unnamed-${i}`,
    organization: null,
    enrollment_fte: null,
    institution_type: null,
    operations_mandate: null,
    total_square_footage: null,
    total_revenue: null,
  });

const mine = row({ organization_id: "me", organization: { id: "me", name: "My Store", slug: "me" } });

describe("the peer table", () => {
  it("tells a store that chose not to be named why nobody else is, instead of offering tabs", () => {
    const html = renderToStaticMarkup(
      <BenchmarkingComparison allBenchmarking={[mine, unnamed(1), unnamed(2)]} currentOrgId="me" />,
    );
    expect(html).toContain("you chose not to have your store named");
    // Unnamed rows carry no type, mandate or enrolment, so there is nothing to
    // group them by: tabs here would each hold one row, yours.
    expect(html).not.toContain("Same Type");
    expect(html.match(/A member store/g)).toHaveLength(2);
    expect(html).toContain("My Store");
  });

  it("explains it even in a year the store has no row of its own", () => {
    // Langara filed FY2026 and not FY2025, which its FY2026 filing still opens.
    const html = renderToStaticMarkup(
      <BenchmarkingComparison allBenchmarking={[unnamed(1), unnamed(2)]} currentOrgId="me" />,
    );
    expect(html).toContain("you chose not to have your store named");
  });

  it("does not say it twice where the page already has", () => {
    const html = renderToStaticMarkup(
      <BenchmarkingComparison allBenchmarking={[unnamed(1), unnamed(2)]} currentOrgId="other" reasonShownAbove />,
    );
    expect(html).not.toContain("you chose not to have your store named");
  });

  it("groups and says nothing extra for a store that agreed to be named", () => {
    const html = renderToStaticMarkup(
      <BenchmarkingComparison
        allBenchmarking={[mine, row({ organization_id: "b", organization: { id: "b", name: "B", slug: "b" } }), unnamed(2)]}
        currentOrgId="me"
      />,
    );
    expect(html).toContain("Same Type");
    expect(html).not.toContain("chose not to have your store named");
  });
});
