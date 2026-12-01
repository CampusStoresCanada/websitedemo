// A member welcome posts under a real person's name. Twelve people hold admin
// access, and the screen is open to all of them, so "requireAdmin passed" is
// not enough to put words in his mouth.

import { describe, it, expect, vi, beforeEach } from "vitest";

type Row = { id: string; kind: string; status: string; organization_id: string };

let row: Row;
let userEmail: string;
let updates: Record<string, unknown>[] = [];

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/ghosts/draft", () => ({ draftPendingAnnouncementsCore: vi.fn() }));
vi.mock("@/lib/homepage-slides", () => ({
  fetchRecentFirstActivations: vi.fn(),
  NEWEST_ORG_WINDOW_DAYS: 90,
  toCivilDate: vi.fn(),
}));
vi.mock("@/lib/auth/guards", () => ({
  requireAdmin: async () => ({ ok: true, ctx: { userId: "u", userEmail, globalRole: "admin" } }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
      update: (patch: Record<string, unknown>) => {
        const filters: [string, unknown][] = [];
        const matches = () =>
          filters.every(([col, val]) => (row as unknown as Record<string, unknown>)[col] === val);
        const apply = () => {
          if (matches()) updates.push(patch);
          return { data: matches() ? [{ id: row.id }] : [], error: null };
        };
        const chain = {
          eq: (col: string, val: unknown) => {
            filters.push([col, val]);
            return chain;
          },
          select: async () => apply(),
          then: (resolve: (v: unknown) => unknown) => resolve(apply()),
        };
        return chain;
      },
    }),
  }),
}));

const { approveAnnouncement, saveAnnouncementDraft } = await import("../ghost-announcements");

beforeEach(() => {
  updates = [];
  row = { id: "a", kind: "new_member", status: "draft", organization_id: "o" };
  userEmail = "google@campusstores.ca";
});

describe("approving a member welcome", () => {
  it("lets him approve his own", async () => {
    expect((await approveAnnouncement("a")).success).toBe(true);
    expect(updates[0]).toMatchObject({ status: "approved" });
  });

  it("refuses every other admin, and writes nothing", async () => {
    userEmail = "another.admin@example.ca";
    const result = await approveAnnouncement("a");
    expect(result.success).toBe(false);
    expect(result.error).toContain("only Stephen Thomas");
    expect(updates).toEqual([]);
  });

  it("leaves partner announcements open to any admin", async () => {
    row.kind = "new_partner";
    userEmail = "another.admin@example.ca";
    expect((await approveAnnouncement("a")).success).toBe(true);
  });
});

describe("editing a member welcome", () => {
  it("saves a draft's words", async () => {
    expect((await saveAnnouncementDraft("a", "Title", "Hello.")).success).toBe(true);
    expect(updates[0]).toMatchObject({ title: "Title", summary_text: "Hello." });
  });

  it("will not change the words after he has approved them", async () => {
    row.status = "approved";
    const result = await saveAnnouncementDraft("a", "Title", "Something he never read.");
    expect(result.success).toBe(false);
    expect(updates).toEqual([]);
  });

  it("will not save an empty message", async () => {
    expect((await saveAnnouncementDraft("a", "Title", "  ")).success).toBe(false);
    expect(updates).toEqual([]);
  });
});
