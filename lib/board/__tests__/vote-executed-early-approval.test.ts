import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Staff often approve an application while its board vote is still open.
 * When the vote then carries, the approval is already done; it must be
 * recorded as the execution, with the approval's own time and actor, or the
 * "carried votes waiting to be executed" alert never clears.
 */

const { createAdminClientMock } = vi.hoisted(() => ({
  createAdminClientMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: createAdminClientMock,
}));

import { markVoteExecutedIfAlreadyApproved } from "@/lib/board/vote-service";

type Application = { status: string; reviewed_at: string | null; reviewed_by: string | null } | null;

function mockDb(application: Application) {
  const voteUpdates: { values: Record<string, unknown>; filters: [string, string, unknown][] }[] = [];
  const db = {
    voteUpdates,
    from(table: string) {
      if (table === "signup_applications") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: application }),
        };
        return chain;
      }
      if (table === "board_votes") {
        return {
          update(values: Record<string, unknown>) {
            const entry = { values, filters: [] as [string, string, unknown][] };
            voteUpdates.push(entry);
            const chain = {
              eq: (col: string, val: unknown) => (entry.filters.push(["eq", col, val]), chain),
              is: (col: string, val: unknown) => (entry.filters.push(["is", col, val]), chain),
              then: (resolve: (v: { error: null }) => void) => resolve({ error: null }),
            };
            return chain;
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return db;
}

beforeEach(() => vi.clearAllMocks());

describe("markVoteExecutedIfAlreadyApproved", () => {
  it("records an approval made before the vote closed, with its own time and actor", async () => {
    const db = mockDb({ status: "approved", reviewed_at: "2026-11-24T14:37:28.157Z", reviewed_by: "staff-1" });
    createAdminClientMock.mockReturnValue(db);

    const recorded = await markVoteExecutedIfAlreadyApproved("app-1");

    expect(recorded).toBe(true);
    expect(db.voteUpdates).toHaveLength(1);
    expect(db.voteUpdates[0].values).toEqual({
      executed_at: "2026-11-24T14:37:28.157Z",
      executed_by: "staff-1",
    });
    // Same guard as every execution: only a carried vote, only once.
    expect(db.voteUpdates[0].filters).toEqual([
      ["eq", "application_id", "app-1"],
      ["eq", "status", "carried"],
      ["is", "executed_at", null],
    ]);
  });

  it.each(["pending", "verified", "rejected", "merged"])(
    "leaves a %s application for a human",
    async (status) => {
      const db = mockDb({ status, reviewed_at: null, reviewed_by: null });
      createAdminClientMock.mockReturnValue(db);

      expect(await markVoteExecutedIfAlreadyApproved("app-1")).toBe(false);
      expect(db.voteUpdates).toHaveLength(0);
    }
  );

  it("does nothing when the application cannot be found", async () => {
    const db = mockDb(null);
    createAdminClientMock.mockReturnValue(db);

    expect(await markVoteExecutedIfAlreadyApproved("app-1")).toBe(false);
    expect(db.voteUpdates).toHaveLength(0);
  });

  it("does not invent an approval time", async () => {
    const db = mockDb({ status: "approved", reviewed_at: null, reviewed_by: "staff-1" });
    createAdminClientMock.mockReturnValue(db);

    expect(await markVoteExecutedIfAlreadyApproved("app-1")).toBe(false);
    expect(db.voteUpdates).toHaveLength(0);
  });
});
