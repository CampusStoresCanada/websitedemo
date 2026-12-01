import { createAdminClient } from "@/lib/supabase/admin";
import type { StatementParts } from "@/lib/benchmarking/financial-lines";
import type { SurveyCategory } from "@/lib/actions/benchmarking-categories";

/**
 * The category rows, income and expenses behind a set of submissions.
 *
 * ⛔ ONE loader, for the stored metrics, the comparison page and the leak trace.
 * It lived inside the metrics action, so the comparison never called it: it ran
 * computeMetrics on the bare row, and from FY2026 the bare row holds none of
 * these figures. Every FY2026 store would have compared as a page of dashes.
 *
 * ⛔ Read straight through the admin client rather than the guarded loaders in
 * lib/actions/benchmarking-*. Those guard on the SIGNED-IN user, and this runs
 * from a cron, from an admin recompute, and on behalf of a member reading other
 * stores' figures, where that user is absent or the wrong one. Borrowing a
 * member-facing guard here would fail closed and quietly produce nulls.
 *
 * ⛔ A failed read throws. An empty result would be indistinguishable from a
 * store that reported nothing, and it would move every median it touched.
 */

/** Stores per request: each has up to 15 categories, and a reply stops at 1,000 rows. */
const CHUNK = 20;

/** Earlier submissions hold their figures on the row and have nothing to load. */
const FIRST_CATEGORY_YEAR = 2026;

type Row = Record<string, unknown>;

function shapeCategory(c: Row): SurveyCategory {
  return {
    id: c.id as string,
    department: (c.department as string) ?? "",
    splitBySubcategory: Boolean(c.split_by_subcategory),
    buyerContactIds: (c.buyer_contact_ids as string[] | null) ?? [],
    locations: [],
    // Every line, in the shape loadCategories returns. Which of them count is
    // decided by linesInUse(), so the report and the review screen apply one
    // rule rather than each having its own.
    lines: ((c.benchmarking_category_lines as Row[] | null) ?? []).map((l) => ({
      id: l.id as string,
      subcategory: (l.subcategory as string | null) ?? null,
      retailSales: (l.retail_sales as number | null) ?? null,
      onlineSales: (l.online_sales as number | null) ?? null,
      grossMarginPct: (l.gross_margin_pct as number | null) ?? null,
      inventoryOpen: (l.inventory_open as number | null) ?? null,
      inventoryClose: (l.inventory_close as number | null) ?? null,
      unitsSold: (l.units_sold as number | null) ?? null,
      unitsAvailable: (l.units_available as number | null) ?? null,
    })),
  } as SurveyCategory;
}

/** Keyed by `benchmarking.id`. Every row passed in gets an entry. */
export async function loadStatementParts(
  db: ReturnType<typeof createAdminClient>,
  rows: Row[],
): Promise<Map<string, StatementParts>> {
  const out = new Map<string, StatementParts>();
  for (const row of rows) {
    out.set(row.id as string, {
      gmCategories: [],
      cmCategories: [],
      otherIncome: [],
      otherExpenses: [],
      formData: row,
    });
  }

  const ids = rows
    .filter((r) => !(Number(r.fiscal_year) < FIRST_CATEGORY_YEAR))
    .map((r) => r.id as string);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);

    const [categories, income, expenses] = await Promise.all([
      db
        .from("benchmarking_categories")
        .select(
          "id, benchmarking_id, scope, department, split_by_subcategory, buyer_contact_ids, benchmarking_category_lines(id, subcategory, retail_sales, online_sales, gross_margin_pct, inventory_open, inventory_close, units_sold, units_available)",
        )
        .in("benchmarking_id", chunk),
      db
        .from("benchmarking_other_income")
        .select("benchmarking_id, amount, counts_as_income, direct_cost, direct_cost_in_expenses")
        .in("benchmarking_id", chunk),
      db
        .from("benchmarking_other_expenses")
        .select("benchmarking_id, amount")
        .in("benchmarking_id", chunk),
    ]);

    const failed = categories.error ?? income.error ?? expenses.error;
    if (failed) throw new Error(`Could not read the survey statement: ${failed.message}`);

    for (const c of (categories.data ?? []) as Row[]) {
      const parts = out.get(c.benchmarking_id as string);
      if (!parts) continue;
      if (c.scope === "general_merchandise") parts.gmCategories.push(shapeCategory(c));
      else if (c.scope === "course_materials") parts.cmCategories.push(shapeCategory(c));
    }
    for (const r of (income.data ?? []) as Row[]) {
      out.get(r.benchmarking_id as string)?.otherIncome.push({
        amount: (r.amount as number | null) ?? null,
        countsAsIncome: (r.counts_as_income as boolean | null) ?? true,
        directCost: (r.direct_cost as number | null) ?? null,
        directCostInExpenses: (r.direct_cost_in_expenses as boolean | null) ?? true,
      });
    }
    for (const r of (expenses.data ?? []) as Row[]) {
      out.get(r.benchmarking_id as string)?.otherExpenses.push({
        amount: (r.amount as number | null) ?? null,
      });
    }
  }

  return out;
}
