import { computeMetrics, type MetricSourceRow } from "./metrics";
import { categorySalesTotal, deriveStatement, type StatementParts } from "./financial-lines";

/**
 * The money on a store's own profile, whichever way that year was filed.
 *
 * ⛔ Same derivation as the report. Up to FY2025 these are columns on the row.
 * From FY2026 they come from the category tables and the columns are retired,
 * so reading the row gave every FY2026 profile $0 in sales and a 0% margin.
 */
export interface OrgPageFigures {
  /** False for a year that is read from its own columns. */
  fromCategories: boolean;
  totalRevenue: number | null;
  inStoreSales: number | null;
  onlineSales: number | null;
  otherIncome: number | null;
  grossMargin: number | null;
  costOfSales: number | null;
  operatingExpenses: number | null;
  /** Operating income from FY2026, the net profit a store reported before it. */
  bottomLine: number | null;
  bottomLinePct: number | null;
  /** Largest first. Empty for a year that was not filed by category. */
  departments: { label: string; sales: number }[];
}

const num = (v: unknown): number | null =>
  v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);

export function buildOrgPageFigures(
  row: Record<string, unknown>,
  parts: StatementParts | undefined,
): OrgPageFigures {
  const metrics = computeMetrics(row as MetricSourceRow, { statement: parts });
  const statement = parts ? deriveStatement(parts) : null;

  if (!parts || !statement?.fromCategories) {
    return {
      fromCategories: false,
      totalRevenue: metrics.total_revenue,
      inStoreSales: num(row.total_gross_sales_instore),
      onlineSales: num(row.total_online_sales),
      otherIncome: null,
      grossMargin: metrics.gross_margin,
      costOfSales: num(row.total_cogs),
      operatingExpenses: null,
      bottomLine: num(row.net_profit),
      bottomLinePct: metrics.net_margin_pct,
      departments: [],
    };
  }

  return {
    fromCategories: true,
    totalRevenue: statement.totalRevenue,
    inStoreSales: statement.merchandiseRetail + statement.courseMaterialsRetail,
    onlineSales: statement.onlineSales,
    otherIncome: statement.otherIncome,
    grossMargin: statement.grossMargin,
    costOfSales: statement.costOfSales,
    operatingExpenses: statement.operatingExpenses,
    bottomLine: statement.operatingIncome,
    bottomLinePct: metrics.net_margin_pct,
    departments: [...parts.gmCategories, ...parts.cmCategories]
      .map((c) => ({ label: c.department, sales: categorySalesTotal([c]) }))
      .filter((d) => d.sales !== 0)
      .sort((a, b) => b.sales - a.sales),
  };
}
