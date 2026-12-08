import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * reviveMembershipToGrace and reviveMembership are complements, and the thing
 * worth pinning is the seam between them: whether an org still holds paid
 * coverage decides which one is correct. Getting that backwards is not a
 * cosmetic error — starting a grace clock on a member who has paid through a
 * future date puts them on a countdown to `locked` their own money should have
 * prevented.
 */

const {
  requireAuthenticatedMock,
  isGlobalAdminMock,
  createAdminClientMock,
  transitionMembershipStateMock,
  createProgramInvoiceMock,
  finalizeAndSendInvoiceMock,
  computeNewExpiresAtMock,
  stripeRetrieveMock,
  logAuditEventSafeMock,
} = vi.hoisted(() => ({
  requireAuthenticatedMock: vi.fn(),
  isGlobalAdminMock: vi.fn(),
  createAdminClientMock: vi.fn(),
  transitionMembershipStateMock: vi.fn(),
  createProgramInvoiceMock: vi.fn(),
  finalizeAndSendInvoiceMock: vi.fn(),
  computeNewExpiresAtMock: vi.fn(),
  stripeRetrieveMock: vi.fn(),
  logAuditEventSafeMock: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({
  requireAuthenticated: requireAuthenticatedMock,
  isGlobalAdmin: isGlobalAdminMock,
  canManageOrganization: vi.fn(() => true),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: createAdminClientMock }));
vi.mock("@/lib/membership/state-machine", () => ({
  transitionMembershipState: transitionMembershipStateMock,
}));
vi.mock("@/lib/stripe/billing", () => ({
  createProgramInvoice: createProgramInvoiceMock,
  finalizeAndSendInvoice: finalizeAndSendInvoiceMock,
}));
vi.mock("@/lib/stripe/client", () => ({
  stripe: { invoices: { retrieve: stripeRetrieveMock } },
}));
vi.mock("@/lib/membership/renewal-activation", () => ({
  computeNewExpiresAt: computeNewExpiresAtMock,
}));
vi.mock("@/lib/policy/engine", () => ({
  getActivePolicySet: vi.fn(async () => ({ id: "policy-set-1" })),
  getEffectivePolicy: vi.fn(),
  getRenewalConfig: vi.fn(),
}));
vi.mock("@/lib/ops/audit", () => ({ logAuditEventSafe: logAuditEventSafeMock }));
vi.mock("@/lib/comms/send", () => ({ sendTransactional: vi.fn() }));
vi.mock("@/lib/renewal/jobs", () => ({ resolveRenewalRecipients: vi.fn() }));
vi.mock("@/lib/renewal/opt-out-scope", () => ({ resolveOptOutScope: vi.fn() }));

import { reviveMembershipToGrace } from "../renewal";

const ORG = "org-mohawk";

/** Serves the organizations read plus the tables the billing step touches. */
function dbReturning(
  org: Record<string, unknown>,
  opts: { existingInvoice?: Record<string, unknown> | null; unarchiveError?: string } = {}
) {
  const orgUpdates: Record<string, unknown>[] = [];
  return {
    orgUpdates,
    from: (table: string) => {
      if (table === "organizations") {
        return {
          update: (values: Record<string, unknown>) => {
            orgUpdates.push(values);
            return {
              eq: async () => ({ error: opts.unarchiveError ? { message: opts.unarchiveError } : null }),
            };
          },
          select: () => ({
            eq: () => ({ single: async () => ({ data: org, error: null }) }),
          }),
        };
      }
      if (table === "invoices") {
        const b: Record<string, unknown> = {};
        Object.assign(b, {
          select: () => b,
          eq: () => b,
          in: () => b,
          not: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({ data: opts.existingInvoice ?? null, error: null }),
        });
        return b;
      }
      if (table === "conference_orders") {
        const o: Record<string, unknown> = {};
        Object.assign(o, {
          select: () => o,
          eq: () => o,
          in: () => o,
          order: () => o,
          limit: async () => ({ data: [], error: null }),
        });
        return o;
      }
      if (table === "renewal_events") {
        return { insert: async () => ({ error: null }) };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

/** A date well clear of today's boundary, in the direction asked for. */
function isoOffsetDays(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().split("T")[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  requireAuthenticatedMock.mockResolvedValue({
    ok: true,
    ctx: { userId: "steve", globalRole: "super_admin" },
  });
  isGlobalAdminMock.mockReturnValue(true);
  transitionMembershipStateMock.mockResolvedValue({ success: true });
  computeNewExpiresAtMock.mockResolvedValue({
    billingPeriodStart: "2026-09-24",
    billingPeriodEnd: "2027-08-31",
  });
  createProgramInvoiceMock.mockResolvedValue({ id: "inv-1", stripe_invoice_id: "in_1" });
  finalizeAndSendInvoiceMock.mockResolvedValue(undefined);
  stripeRetrieveMock.mockResolvedValue({ hosted_invoice_url: "https://invoice.example/1" });
});

describe("reviveMembershipToGrace", () => {
  it("moves a lapsed canceled org into grace AND bills it", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "canceled", membership_expires_at: null })
    );

    const result = await reviveMembershipToGrace(ORG, "Edward is bringing them back");

    expect(result.success).toBe(true);
    expect(transitionMembershipStateMock).toHaveBeenCalledWith(
      ORG,
      "grace",
      "admin",
      "steve",
      "Edward is bringing them back",
      expect.objectContaining({ revived_from: "canceled" })
    );
    // The move alone is what stranded Mohawk and Saint Mary's — in grace, on a
    // clock, with nothing billing them and no screen able to.
    expect(createProgramInvoiceMock).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ billingPeriodEnd: "2027-08-31" })
    );
    expect(finalizeAndSendInvoiceMock).toHaveBeenCalledWith("inv-1");
    expect(result.invoiceUrl).toBe("https://invoice.example/1");
  });

  it("bills an org already stranded in grace, without moving it again", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "grace", membership_expires_at: null })
    );

    const result = await reviveMembershipToGrace(ORG, "Finish the revive");

    expect(result.success).toBe(true);
    // Already in grace — transitioning again would write a second, misleading
    // state-log row saying it moved when it did not.
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).toHaveBeenCalled();
  });

  it("reuses an unpaid invoice rather than double-billing on a re-click", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning(
        { id: ORG, name: "Mohawk", membership_status: "grace", membership_expires_at: null },
        { existingInvoice: { id: "inv-old", stripe_invoice_id: "in_old", status: "invoiced" } }
      )
    );

    const result = await reviveMembershipToGrace(ORG, "Retry");

    expect(result.success).toBe(true);
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
    expect(stripeRetrieveMock).toHaveBeenCalledWith("in_old");
  });

  it("reports the move plainly when billing fails, so a re-click is not mistaken for a fresh start", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "canceled", membership_expires_at: null })
    );
    createProgramInvoiceMock.mockRejectedValue(new Error("Stripe timeout"));

    const result = await reviveMembershipToGrace(ORG, "Reason");

    expect(result.success).toBe(false);
    // Moved but unbilled is not the same failure as never moved.
    expect(result.movedToGrace).toBe(true);
    expect(result.error).toMatch(/Moved to grace, but the invoice failed/i);
    expect(result.error).toMatch(/Stripe timeout/);
    expect(transitionMembershipStateMock).toHaveBeenCalled();
  });

  it("un-archives an org it brings back, so it is not billed while hidden", async () => {
    const db = dbReturning({
      id: ORG,
      name: "BMF",
      membership_status: "canceled",
      membership_expires_at: null,
      archived_at: "2026-09-14T00:00:00Z",
    });
    createAdminClientMock.mockReturnValue(db);

    const result = await reviveMembershipToGrace(ORG, "Returning applicant");

    expect(result).toMatchObject({ success: true, movedToGrace: true, invoiceId: "inv-1" });
    expect(db.orgUpdates).toEqual([expect.objectContaining({ archived_at: null })]);
    expect(logAuditEventSafeMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "organization_unarchived", entityId: ORG, actorId: "steve" })
    );
  });

  it("neither moves nor bills an org it could not un-archive", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning(
        {
          id: ORG,
          name: "BMF",
          membership_status: "canceled",
          membership_expires_at: null,
          archived_at: "2026-09-14T00:00:00Z",
        },
        { unarchiveError: "timeout" }
      )
    );

    const result = await reviveMembershipToGrace(ORG, "Returning applicant");

    expect(result).toEqual({ success: false, error: "Could not un-archive BMF: timeout" });
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("leaves an org that was never archived alone", async () => {
    const db = dbReturning({
      id: ORG,
      name: "Mohawk",
      membership_status: "canceled",
      membership_expires_at: null,
      archived_at: null,
    });
    createAdminClientMock.mockReturnValue(db);

    await reviveMembershipToGrace(ORG, "Rejoining");

    expect(db.orgUpdates).toEqual([]);
    expect(logAuditEventSafeMock).not.toHaveBeenCalled();
  });

  it("admits a newly approved partner into grace, billing them with the invoice approval already sent", async () => {
    // Kivuto, 2026-11: approved in November, dues falling due in January.
    createAdminClientMock.mockReturnValue(
      dbReturning(
        { id: ORG, name: "Kivuto", membership_status: "approved", membership_expires_at: null },
        { existingInvoice: { id: "inv-approval", stripe_invoice_id: "in_approval", status: "invoiced" } }
      )
    );

    const result = await reviveMembershipToGrace(ORG, "Signed Nov 12, pays Jan 1 per agreement");

    expect(result.success).toBe(true);
    expect(transitionMembershipStateMock).toHaveBeenCalledWith(
      ORG,
      "grace",
      "admin",
      "steve",
      "Signed Nov 12, pays Jan 1 per agreement",
      expect.objectContaining({ revived_from: "approved" })
    );
    // The approval's invoice is the one they owe; a second would bill them twice.
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
    expect(stripeRetrieveMock).toHaveBeenCalledWith("in_approval");
  });

  it("refuses a member with no Student FTE before un-archiving, moving or billing it", async () => {
    // VIU, 2026-12-08: revived with a blank FTE and billed the top tier.
    const db = dbReturning({
      id: ORG,
      name: "VIU",
      type: "Member",
      fte: null,
      membership_status: "canceled",
      membership_expires_at: null,
      archived_at: "2026-09-14T00:00:00Z",
    });
    createAdminClientMock.mockReturnValue(db);

    const result = await reviveMembershipToGrace(ORG, "Rejoining");

    expect(result.success).toBe(false);
    expect(result.movedToGrace).toBeUndefined();
    expect(result.error).toMatch(/VIU has no Student FTE on file/);
    expect(db.orgUpdates).toEqual([]);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("revives and bills a member whose Student FTE is on file", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({
        id: ORG,
        name: "VIU",
        type: "Member",
        fte: 8258,
        membership_status: "canceled",
        membership_expires_at: null,
      })
    );

    const result = await reviveMembershipToGrace(ORG, "Rejoining");

    expect(result.success).toBe(true);
    expect(createProgramInvoiceMock).toHaveBeenCalled();
  });

  it("lets a member with no FTE through when an open invoice is reused rather than priced", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning(
        { id: ORG, name: "VIU", type: "Member", fte: null, membership_status: "grace", membership_expires_at: null },
        { existingInvoice: { id: "inv-open", stripe_invoice_id: "in_open", status: "invoiced" } }
      )
    );

    const result = await reviveMembershipToGrace(ORG, "Retry");

    expect(result.success).toBe(true);
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
    expect(stripeRetrieveMock).toHaveBeenCalledWith("in_open");
  });

  it("does not ask a partner for an FTE: partner dues are a flat rate", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({
        id: ORG,
        name: "Kivuto",
        type: "Vendor Partner",
        fte: null,
        membership_status: "canceled",
        membership_expires_at: null,
      })
    );

    const result = await reviveMembershipToGrace(ORG, "Rejoining");

    expect(result.success).toBe(true);
    expect(createProgramInvoiceMock).toHaveBeenCalled();
  });

  it("treats an expiry in the past as lapsed", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({
        id: ORG,
        name: "Mohawk",
        membership_status: "canceled",
        membership_expires_at: isoOffsetDays(-400),
      })
    );

    const result = await reviveMembershipToGrace(ORG, "Rejoining");

    expect(result.success).toBe(true);
    expect(transitionMembershipStateMock).toHaveBeenCalled();
  });

  it("refuses an org whose paid coverage is still in force, pointing at restore", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({
        id: ORG,
        name: "Langara",
        membership_status: "canceled",
        membership_expires_at: isoOffsetDays(200),
      })
    );

    const result = await reviveMembershipToGrace(ORG, "Cancelled by mistake");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/restored to active/i);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("refuses an org that is neither canceled nor lapsed", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "active", membership_expires_at: null })
    );

    const result = await reviveMembershipToGrace(ORG, "Reason");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/canceled, lapsed or newly approved/i);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });

  it("requires a global admin", async () => {
    isGlobalAdminMock.mockReturnValue(false);
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "canceled", membership_expires_at: null })
    );

    const result = await reviveMembershipToGrace(ORG, "Reason");

    expect(result.success).toBe(false);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
  });

  it("requires a reason, so the state log is never blank", async () => {
    createAdminClientMock.mockReturnValue(
      dbReturning({ id: ORG, name: "Mohawk", membership_status: "canceled", membership_expires_at: null })
    );

    const result = await reviveMembershipToGrace(ORG, "   ");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/reason is required/i);
    expect(transitionMembershipStateMock).not.toHaveBeenCalled();
    expect(createProgramInvoiceMock).not.toHaveBeenCalled();
  });
});
