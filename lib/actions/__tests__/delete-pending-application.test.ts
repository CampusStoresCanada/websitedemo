import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Deleting a pending application is permanent and tells nobody, so what matters
 * is everything it refuses: the wrong person, a decided application, one with a
 * payment behind it, one the board is voting on (the vote would cascade away),
 * and one that moved on while the admin was reading it.
 */

const { createAdminClientMock, requireSuperAdminMock, resolveAlertsMock, auditMock } = vi.hoisted(() => ({
  createAdminClientMock: vi.fn(),
  requireSuperAdminMock: vi.fn(),
  resolveAlertsMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: createAdminClientMock }));
vi.mock("@/lib/email/send", () => ({ sendEmail: vi.fn(), sendEmailBatch: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({ requireSuperAdmin: requireSuperAdminMock }));
vi.mock("@/lib/ops/alerts", () => ({
  raiseAlertIfNotOpen: vi.fn(),
  resolveAlertsByRuleKey: resolveAlertsMock,
}));
vi.mock("@/lib/ops/audit", () => ({ logAuditEventSafe: auditMock }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/lib/stripe/client", () => ({ stripe: {}, isTestMode: true }));

type Row = Record<string, unknown>;
type Read = { data: Row[] | null; error: { message: string } | null };

const APP = {
  id: "a1",
  status: "pending_verification",
  application_type: "member",
  applicant_name: "Someone",
  applicant_email: "someone@example.com",
  application_data: { organization_name: "Example College" },
  created_at: "2026-11-13T16:20:03Z",
  paid_at: null,
} as Row;

/**
 * `app` is what the admin's read returns; `live` is the row the DELETE meets. The
 * DELETE only matches when every filter it was given matches the live row.
 */
function mockDb(opts: { app?: Row | null; live?: Row; votes?: Read; payments?: Read } = {}) {
  const app = opts.app === undefined ? APP : opts.app;
  const live = opts.live ?? app ?? {};
  const empty: Read = { data: [], error: null };
  const filters: Array<[string, unknown]> = [];
  const deleted = vi.fn();

  const deleteChain = {
    eq: (col: string, val: unknown) => (filters.push([col, val]), deleteChain),
    is: (col: string, val: unknown) => (filters.push([col, val]), deleteChain),
    select: () => {
      const hit = filters.every(([col, val]) => live[col] === val);
      if (hit) deleted();
      return Promise.resolve({ data: hit ? [{ id: live.id }] : [], error: null });
    },
  };

  createAdminClientMock.mockReturnValue({
    from: (table: string) => {
      if (table === "signup_applications") {
        return {
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: app, error: null }) }) }),
          delete: () => deleteChain,
        };
      }
      const read = table === "board_votes" ? opts.votes ?? empty : opts.payments ?? empty;
      return { select: () => ({ eq: () => ({ limit: () => Promise.resolve(read) }) }) };
    },
  });
  return { deleted };
}

async function del() {
  const mod = await import("@/lib/actions/applications");
  return mod.deletePendingApplication("a1");
}

describe("deletePendingApplication", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    resolveAlertsMock.mockResolvedValue(undefined);
    requireSuperAdminMock.mockResolvedValue({ ok: true, ctx: { userId: "sa-1" } });
  });

  it.each(["pending_verification", "pending_review"])("deletes one in %s and records it", async (status) => {
    const { deleted } = mockDb({ app: { ...APP, status } });

    expect(await del()).toEqual({ success: true });
    expect(deleted).toHaveBeenCalledOnce();
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "application_deleted",
        entityId: "a1",
        actorId: "sa-1",
        details: expect.objectContaining({ applicantEmail: "someone@example.com", organization: "Example College" }),
      })
    );
  });

  it("refuses anyone but a super admin", async () => {
    requireSuperAdminMock.mockResolvedValue({ ok: false, error: "Forbidden" });
    const { deleted } = mockDb();

    expect((await del()).success).toBe(false);
    expect(deleted).not.toHaveBeenCalled();
  });

  it.each(["approved", "rejected"])("refuses one already %s", async (status) => {
    const { deleted } = mockDb({ app: { ...APP, status } });

    expect((await del()).error).toContain(status);
    expect(deleted).not.toHaveBeenCalled();
  });

  it.each([
    ["paid on the application", { app: { ...APP, paid_at: "2026-11-13T00:00:00Z" } }, /paid/i],
    ["a linked booth payment", { payments: { data: [{ id: "p1" }], error: null } }, /paid/i],
    ["a board vote", { votes: { data: [{ id: "v1" }], error: null } }, /vote/i],
    ["a failed vote lookup", { votes: { data: null, error: { message: "boom" } } }, /nothing was deleted/i],
    ["a failed payment lookup", { payments: { data: null, error: { message: "boom" } } }, /nothing was deleted/i],
  ])("refuses with %s", async (_label, opts, message) => {
    const { deleted } = mockDb(opts);

    expect((await del()).error).toMatch(message);
    expect(deleted).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("leaves it alone, hold and all, if it moved on since it was read", async () => {
    const { deleted } = mockDb({
      app: { ...APP, status: "pending_review" },
      live: { ...APP, status: "approved" },
    });

    expect((await del()).error).toMatch(/changed/i);
    expect(deleted).not.toHaveBeenCalled();
    expect(resolveAlertsMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("closes a duplicate-hold alert once the application is gone", async () => {
    mockDb({ app: { ...APP, status: "pending_review" } });

    await del();
    expect(resolveAlertsMock).toHaveBeenCalledWith(expect.stringContaining("a1"));
  });
});
