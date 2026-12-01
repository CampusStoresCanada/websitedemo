import { describe, it, expect } from "vitest";
import { categorySalesTotal } from "../financial-lines";
import type { SurveyCategory } from "@/lib/actions/benchmarking-categories";

/**
 * A split department keeps its whole-department row, and putting the split back
 * keeps the subcategory rows. Either way one set counts. York's review screen
 * showed 482,626 for a department that sold 241,313 (2026-12-01).
 */
const supplies = (splitBySubcategory: boolean) =>
  ({
    id: "c",
    department: "School Office & Lab Supplies",
    splitBySubcategory,
    buyerContactIds: [],
    locations: [],
    lines: [
      { id: "0", subcategory: null, retailSales: 232_543, onlineSales: 8_770 },
      { id: "1", subcategory: "Office Supplies", retailSales: 179_193, onlineSales: 7_758 },
      { id: "2", subcategory: "Lab Supplies", retailSales: null, onlineSales: null },
      { id: "3", subcategory: "Art Supplies", retailSales: 53_350, onlineSales: 1_012 },
    ],
  }) as unknown as SurveyCategory;

describe("a department's sales", () => {
  it.each([true, false])("are counted once, split or not (split: %s)", (split) => {
    expect(categorySalesTotal([supplies(split)])).toBe(241_313);
  });
});
