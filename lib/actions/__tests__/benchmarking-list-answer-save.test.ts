import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Do you run a store inside another store?" is one typed answer held in a
 * text[] column. It was sent as a bare string, Postgres refused it with
 *   22P02 malformed array literal: "No"
 * and seven schools lost their FY2026 answer between Nov 4 and Nov 30, 2026.
 */

const ROW_ID = "bm-1";

const state = vi.hoisted(() => ({ updates: [] as Record<string, unknown>[] }));

vi.mock("@/lib/auth/guards", () => ({
  requireAuthenticated: async () => ({
    ok: true,
    ctx: { userId: "user-admin", globalRole: null, orgAdminOrgIds: ["org-1"], supabase: {} },
  }),
  isGlobalAdmin: () => false,
  canManageOrganization: () => true,
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              id: ROW_ID,
              organization_id: "org-1",
              status: "draft",
              respondent_delegate_profile_id: null,
            },
            error: null,
          }),
        }),
      }),
      update: (values: Record<string, unknown>) => {
        state.updates.push(values);
        return { eq: async () => ({ error: null }) };
      },
    }),
  }),
}));

import { saveBenchmarkingField } from "../benchmarking-survey";
import { OTHER_SENTINEL } from "@/lib/benchmarking/field-registry";

beforeEach(() => {
  state.updates = [];
});

describe("a typed answer whose column is a list", () => {
  it("stores the answer as a one-item list", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "store_in_stores", "No");
    expect(result.success).toBe(true);
    expect(state.updates[0].store_in_stores).toEqual(["No"]);
  });

  it("keeps a sentence whole instead of splitting it on its commas", async () => {
    const answer = "Yes, a coffee kiosk, run by Food Services";
    await saveBenchmarkingField(ROW_ID, "store_in_stores", answer);
    expect(state.updates[0].store_in_stores).toEqual([answer]);
  });

  it("hands the form back the list, so the screen holds what was stored", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "store_in_stores", "  No ");
    expect(result.correctedValue).toEqual(["No"]);
  });

  it.each([null, "", "   "])("clears to null, never to an empty list: %j", async (value) => {
    await saveBenchmarkingField(ROW_ID, "store_in_stores", value);
    expect(state.updates[0].store_in_stores).toBeNull();
  });

  it("still refuses an answer longer than the box allows", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "store_in_stores", "x".repeat(2001));
    expect(result.success).toBe(false);
    expect(state.updates).toHaveLength(0);
  });

  it("leaves an ordinary text answer as text", async () => {
    await saveBenchmarkingField(ROW_ID, "store_name", "Campus Store");
    expect(state.updates[0].store_name).toBe("Campus Store");
  });
});

describe("a dropdown that offers Something else", () => {
  it.each([
    ["inventory_count_style", "Spot checks every Friday"],
    ["benefits_paid_by", "The students' union pays them"],
    ["ia_ea_program_type", "A campus-wide e-text fee"],
    ["ia_ea_enrolment_model", "Depends on the faculty"],
    ["ia_ea_collection_model", "The publisher bills the student"],
  ])("stores what was typed: %s", async (field, typed) => {
    const result = await saveBenchmarkingField(ROW_ID, field, typed);
    expect(result).toEqual({ success: true });
    expect(state.updates[0][field]).toBe(typed);
  });

  it("stores a listed answer as before", async () => {
    await saveBenchmarkingField(ROW_ID, "benefits_paid_by", "The store pays them");
    expect(state.updates[0].benefits_paid_by).toBe("The store pays them");
  });

  it("never stores the words that only open the box", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "benefits_paid_by", OTHER_SENTINEL);
    expect(result).toEqual({ success: true });
    expect(state.updates[0].benefits_paid_by).toBeNull();
  });

  it("refuses an answer too long to read, saying how long is allowed", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "benefits_paid_by", "x".repeat(501));
    expect(result.success).toBe(false);
    expect(result.error).toContain("500");
    expect(state.updates).toHaveLength(0);
  });

  it("still holds an ordinary dropdown to its list", async () => {
    const result = await saveBenchmarkingField(ROW_ID, "operations_mandate", "Whatever");
    expect(result.success).toBe(false);
    expect(state.updates).toHaveLength(0);
  });
});
