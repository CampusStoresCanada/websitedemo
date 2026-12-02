import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Merging an application into an existing org must bill it only when that org
 * holds no membership, or is canceled with nothing paid.
 *
 * Red River College (2026-10) re-applied as a returning member. The duplicate
 * check matched its old record, a Non-Member with no membership status, and the
 * merge, which assumed any matched org was already billed, granted a login and
 * stopped. RRC was left with nothing to pay and no button anywhere that could
 * start a membership from no status. An org that already holds a membership
 * must still never be charged again by a merge.
 *
 * BMF and Coast Mountain College (2026-11) were the same failure one status
 * along: canceled counted as already billed, so they were marked approved with
 * no membership, no invoice and no email. The merge now sends those through
 * Revive & bill, which runs for real here: lib/actions/renewal is not mocked.
 */

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  transitionMembershipState: vi.fn(),
  createProgramInvoice: vi.fn(),
  finalizeAndSendInvoice: vi.fn(),
  setInvoicePayer: vi.fn(),
  sendEmail: vi.fn(),
  applicationApprovedEmail: vi.fn(),
  mirrorFieldsToMembership: vi.fn(),
  attachLoginToContact: vi.fn(),
  activateMembershipRenewal: vi.fn(),
  createStripeCustomer: vi.fn(),
  stripeRetrieve: vi.fn(),
  isGlobalAdmin: vi.fn(),
  appUpdates: [] as Record<string, unknown>[],
  inserts: [] as { table: string; values: unknown }[],
  withdrawVoteForApplication: vi.fn(),
  orgUpdates: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/auth/guards", () => ({
  requireSuperAdmin: vi.fn(async () => ({ ok: true, ctx: { userId: "admin-1" } })),
  requireAdmin: vi.fn(),
  requireAuthenticated: vi.fn(async () => ({
    ok: true,
    ctx: { userId: "admin-1", globalRole: "super_admin" },
  })),
  canManageOrganization: vi.fn(),
  isGlobalAdmin: mocks.isGlobalAdmin,
}));
vi.mock("@/lib/supabase/user-lookup", () => ({
  findUserByEmail: vi.fn(async () => ({ id: "user-ken" })),
}));
vi.mock("@/lib/membership/state-machine", () => ({
  transitionMembershipState: mocks.transitionMembershipState,
}));
vi.mock("@/lib/membership/mirror", () => ({
  mirrorFieldsToMembership: mocks.mirrorFieldsToMembership,
}));
vi.mock("@/lib/membership/renewal-activation", () => ({
  activateMembershipRenewal: mocks.activateMembershipRenewal,
  isRenewalWindowOpen: vi.fn(),
  computeNewExpiresAt: vi.fn(async () => ({
    billingPeriodStart: "2026-09-01",
    billingPeriodEnd: "2027-08-31",
  })),
  nextCycleStartOnOrAfter: vi.fn(),
  isWithinPreRenewalSkipWindow: vi.fn(() => false),
}));
vi.mock("@/lib/policy/engine", () => ({
  getRenewalConfig: vi.fn(async () => ({
    cycle_start_month_day: "09-01",
    pre_renewal_skip_stub_days: 30,
  })),
  getActivePolicySet: vi.fn(async () => ({ id: "policy-set-1" })),
  getEffectivePolicy: vi.fn(),
}));
vi.mock("@/lib/comms/send", () => ({ sendTransactional: vi.fn() }));
vi.mock("@/lib/renewal/jobs", () => ({ resolveRenewalRecipients: vi.fn() }));
vi.mock("@/lib/renewal/outreach", () => ({ logRenewalContact: vi.fn() }));
vi.mock("@/lib/renewal/board-report", () => ({ resolveBoardRenewalWindow: vi.fn() }));
vi.mock("@/lib/stripe/billing", () => ({
  createStripeCustomer: mocks.createStripeCustomer,
  createProgramInvoice: mocks.createProgramInvoice,
  finalizeAndSendInvoice: mocks.finalizeAndSendInvoice,
  setInvoicePayer: mocks.setInvoicePayer,
}));
vi.mock("@/lib/email/send", () => ({
  sendEmail: mocks.sendEmail,
  applicationApprovedEmail: mocks.applicationApprovedEmail,
  accountInviteEmail: vi.fn(),
  paidBoothWelcomeEmail: vi.fn(),
  verificationEmail: vi.fn(),
  applicationReceivedEmail: vi.fn(),
  adminNewApplicationEmail: vi.fn(),
  applicationRejectedEmail: vi.fn(),
}));
vi.mock("@/lib/identity/lifecycle", () => ({
  ensureKnownPerson: vi.fn(async () => ({ personId: "person-ken" })),
  upsertPersonContact: vi.fn(),
  ensurePersonForUser: vi.fn(async () => ({ personId: "person-ken" })),
  linkUserToPerson: vi.fn(),
}));
vi.mock("@/lib/identity/org-login", () => ({ attachLoginToContact: mocks.attachLoginToContact }));
vi.mock("@/lib/circle/sync", () => ({ enqueueCircleSync: vi.fn() }));
vi.mock("@/lib/circle/config", () => ({ getAccessGroupIds: vi.fn() }));
vi.mock("@/lib/board/vote-service", () => ({
  markVoteExecuted: vi.fn(),
  withdrawVoteForApplication: mocks.withdrawVoteForApplication,
}));
vi.mock("@/lib/ops/alerts", () => ({
  raiseAlertIfNotOpen: vi.fn(),
  resolveAlertsByRuleKey: vi.fn(),
}));
vi.mock("@/lib/ops/audit", () => ({ logAuditEventSafe: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
// applications.ts pulls in the Stripe client transitively, which throws at import
// time without a key.
vi.mock("@/lib/stripe/client", () => ({
  stripe: { invoices: { retrieve: mocks.stripeRetrieve } },
  isTestMode: true,
}));

import { approveApplication, mergeApplicationIntoOrganization } from "../applications";
import { requireAdmin } from "@/lib/auth/guards";
import { logAuditEventSafe } from "@/lib/ops/audit";

const APP = {
  id: "app-1",
  status: "pending_review",
  application_type: "member",
  applicant_email: "khansen2@rrc.ca",
  applicant_name: "Ken Hansen",
  application_data: {
    organization_name: "Red River College Polytechnic",
    website: "https://bookstore.rrc.ca",
    contact_title: "Manager - Campus Store & Print Shoppe",
  },
  paid_at: null,
  paid_booth_entity_id: null,
  paid_conference_id: null,
};

/** Chainable query stand-in: every builder method returns the chain, and the
 *  chain resolves (awaited or via single/maybeSingle) to the table's canned row. */
function mockDb(
  target: { membership_status: string | null; type: string } & Record<string, unknown>,
  app: Record<string, unknown> = APP
) {
  const targetRow = {
    id: "org-rrc",
    name: "Red River Polytech",
    email: null,
    website: "bookstore.rrc.ca",
    fte: 12571,
    is_cancoll_member: false,
    cancoll_tier: null,
    membership_expires_at: null,
    archived_at: null,
    ...target,
  };
  const results: Record<string, { list: unknown; one: unknown }> = {
    signup_applications: { list: null, one: app },
    organizations: { list: [targetRow], one: targetRow },
    invoices: { list: [], one: null },
    user_organizations: { list: [], one: { user_id: "user-ken" } },
  };

  return {
    from(table: string) {
      const r = results[table] ?? { list: [], one: null };
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "ilike", "in", "not", "order", "limit"]) {
        chain[m] = () => chain;
      }
      chain.insert = (values: unknown) => {
        mocks.inserts.push({ table, values });
        return chain;
      };
      chain.update = (values: Record<string, unknown>) => {
        if (table === "organizations") mocks.orgUpdates.push(values);
        if (table === "signup_applications") mocks.appUpdates.push(values);
        return chain;
      };
      chain.single = async () => ({ data: r.one, error: null });
      chain.maybeSingle = async () => ({ data: r.one, error: null });
      chain.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: r.list, error: null });
      return chain;
    },
    rpc: vi.fn(),
    auth: { admin: { createUser: vi.fn(), generateLink: vi.fn() } },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.orgUpdates.length = 0;
  mocks.appUpdates.length = 0;
  mocks.inserts.length = 0;
  mocks.isGlobalAdmin.mockReturnValue(true);
  mocks.activateMembershipRenewal.mockResolvedValue({ success: true });
  mocks.stripeRetrieve.mockResolvedValue({
    hosted_invoice_url: "https://invoice.stripe.com/i/acct_1/live_revived?s=ap",
  });
  mocks.transitionMembershipState.mockResolvedValue({ success: true });
  mocks.createProgramInvoice.mockResolvedValue({ id: "inv-1", stripe_invoice_id: "in_123" });
  mocks.finalizeAndSendInvoice.mockResolvedValue({
    success: true,
    hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_1/live_abc?s=ap",
  });
  mocks.applicationApprovedEmail.mockResolvedValue({ subject: "Approved", html: "<p/>" });
  // Ken already has a login: the merge reuses it and sends no set-up code.
  mocks.attachLoginToContact.mockResolvedValue({
    success: true,
    userId: "user-ken",
    isNewAccount: false,
    membership: "created",
    linkedContactId: "person-ken",
  });
});

describe("mergeApplicationIntoOrganization", () => {
  it("starts a membership, invoices and emails when the matched org holds no membership", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: null, type: "Non-Member" }));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(true);
    expect(mocks.orgUpdates[0]).toMatchObject({ type: "Member" });
    expect(mocks.transitionMembershipState.mock.calls.map((c) => c[1])).toEqual([
      "applied",
      "approved",
    ]);
    // The invoice prices off the memberships row, which the RPC creates bare.
    expect(mocks.mirrorFieldsToMembership).toHaveBeenCalledWith(
      "org-rrc",
      expect.objectContaining({ fte: 12571 }),
      expect.objectContaining({ orgType: "Member" })
    );
    expect(mocks.mirrorFieldsToMembership.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createProgramInvoice.mock.invocationCallOrder[0]
    );
    expect(mocks.createProgramInvoice).toHaveBeenCalledWith(
      "org-rrc",
      expect.objectContaining({ billingPeriodStart: "2026-09-01" })
    );
    expect(mocks.finalizeAndSendInvoice).toHaveBeenCalledWith("inv-1");
    // The approval email hands Ken the pay link, so Ken is the payer.
    expect(mocks.setInvoicePayer).toHaveBeenCalledWith("inv-1", "khansen2@rrc.ca");
    expect(mocks.applicationApprovedEmail).toHaveBeenCalledWith(
      "Ken Hansen",
      "member",
      // The link Stripe issued, never one built from the invoice id.
      "https://invoice.stripe.com/i/acct_1/live_abc?s=ap"
    );
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "khansen2@rrc.ca", subject: "Approved" })
    );
  });

  it("never bills or re-types an org that already holds a membership", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: "active", type: "Member" }));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(true);
    expect(mocks.orgUpdates[0]).not.toHaveProperty("type");
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.mirrorFieldsToMembership).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("never bills or un-archives an org with any live status", async () => {
    for (const membership_status of ["applied", "approved", "active", "grace", "locked", "reactivated"]) {
      mocks.createAdminClient.mockReturnValue(
        mockDb({ membership_status, type: "Member", fte: null, archived_at: "2026-08-04T00:00:00Z" })
      );

      const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

      expect(result).toEqual({ success: true, warning: undefined });
    }
    expect(mocks.orgUpdates.some((u) => "archived_at" in u || "type" in u)).toBe(false);
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("un-archives an org whose membership it starts", async () => {
    mocks.createAdminClient.mockReturnValue(
      mockDb({ membership_status: null, type: "Non-Member", archived_at: "2026-08-04T00:00:00Z" })
    );

    await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(mocks.orgUpdates[0]).toMatchObject({ archived_at: null, type: "Member" });
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
  });

  it("gives the applicant their login through the shared step, linked to their contact", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: "active", type: "Member" }));

    await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(mocks.attachLoginToContact).toHaveBeenCalledWith({
      orgId: "org-rrc",
      email: "khansen2@rrc.ca",
      role: "org_admin",
      contactId: "person-ken",
      displayName: "Ken Hansen",
      ifAlreadyActive: "keep",
    });
  });

  it("stops before invoicing if the membership cannot be started", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: null, type: "Non-Member" }));
    mocks.transitionMembershipState.mockResolvedValueOnce({ success: false, error: "boom" });

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(false);
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

/** BMF: a partner canceled and archived, re-applying. */
const BMF_APP = {
  ...APP,
  application_type: "partner",
  applicant_email: "returning@bmf.example",
  applicant_name: "Sam Returning",
  application_data: { company_name: "BMF", website: "https://bmf.example" },
};
const CANCELED_PARTNER = { name: "BMF", membership_status: "canceled", type: "Vendor Partner", fte: null };

/** True when the merge got as far as marking the application approved. */
const applicationApproved = () => mocks.appUpdates.some((u) => u.status === "approved");

describe("mergeApplicationIntoOrganization into a canceled org", () => {
  it("brings it back through Revive & bill and gets the applicant the pay link", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb(CANCELED_PARTNER, BMF_APP));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result).toEqual({ success: true, warning: undefined });
    // One transition, canceled -> grace. Never the new-org path's applied/approved.
    expect(mocks.transitionMembershipState.mock.calls.map((c) => c[1])).toEqual(["grace"]);
    expect(mocks.transitionMembershipState).toHaveBeenCalledWith(
      "org-rrc",
      "grace",
      "admin",
      "admin-1",
      expect.stringContaining("app-1"),
      expect.objectContaining({ revived_from: "canceled" })
    );
    // Revive & bill's own invoice: the current period in full, no proration.
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.createProgramInvoice).toHaveBeenCalledWith("org-rrc", {
      billingPeriodStart: "2026-09-01",
      billingPeriodEnd: "2027-08-31",
      policySetId: "policy-set-1",
    });
    expect(mocks.inserts).toContainEqual({
      table: "renewal_events",
      values: expect.objectContaining({ event_type: "invoice_generated", invoice_id: "inv-1" }),
    });
    expect(mocks.setInvoicePayer).toHaveBeenCalledWith("inv-1", "returning@bmf.example");
    expect(mocks.applicationApprovedEmail).toHaveBeenCalledWith(
      "Sam Returning",
      "partner",
      "https://invoice.stripe.com/i/acct_1/live_revived?s=ap"
    );
    expect(mocks.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "returning@bmf.example", subject: "Approved" })
    );
    expect(applicationApproved()).toBe(true);
    expect(mocks.appUpdates.find((u) => u.status === "approved")?.review_notes).toMatch(/moved to grace and billed/);
    // Nothing to un-archive.
    expect(mocks.orgUpdates.some((u) => "archived_at" in u)).toBe(false);
  });

  it("un-archives it too, so it appears in Renewals", async () => {
    mocks.createAdminClient.mockReturnValue(
      mockDb({ ...CANCELED_PARTNER, archived_at: "2026-09-14T00:00:00Z" }, BMF_APP)
    );

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result).toEqual({ success: true, warning: undefined });
    expect(mocks.orgUpdates).toContainEqual(expect.objectContaining({ archived_at: null }));
    expect(logAuditEventSafe).toHaveBeenCalledWith(
      expect.objectContaining({ action: "organization_unarchived", entityId: "org-rrc" })
    );
    expect(mocks.transitionMembershipState.mock.calls.map((c) => c[1])).toEqual(["grace"]);
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.applicationApprovedEmail).toHaveBeenCalled();
  });

  it("bills before granting the login, so the applicant is not sent the pay link twice", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb(CANCELED_PARTNER, BMF_APP));

    await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(mocks.finalizeAndSendInvoice.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.attachLoginToContact.mock.invocationCallOrder[0]
    );
  });

  it("makes a former partner kept as a prospect a partner again before billing it", async () => {
    mocks.createAdminClient.mockReturnValue(
      mockDb({ ...CANCELED_PARTNER, type: "Prospective Partner" }, BMF_APP)
    );

    await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(mocks.orgUpdates[0]).toMatchObject({ type: "Vendor Partner" });
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
  });

  it("bills a returning member that has an FTE", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: "canceled", type: "Member", fte: 1200 }));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(true);
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
  });

  it("refuses a member with no FTE before writing anything", async () => {
    // Coast Mountain College. The policy's fallback would bill $1,000 silently.
    for (const membership_status of ["canceled", null]) {
      mocks.createAdminClient.mockReturnValue(
        mockDb({ membership_status, type: membership_status ? "Member" : "Non-Member", fte: null })
      );

      const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/no Student FTE/);
    }
    expect(mocks.orgUpdates).toEqual([]);
    expect(mocks.appUpdates).toEqual([]);
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("leaves one whose paid coverage is still running alone", async () => {
    mocks.createAdminClient.mockReturnValue(
      mockDb(
        {
          ...CANCELED_PARTNER,
          membership_expires_at: new Date(Date.now() + 200 * 86400000).toISOString().split("T")[0],
        },
        BMF_APP
      )
    );

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result).toEqual({ success: true, warning: undefined });
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("settles a pre-paid booth application through the payment path, without billing", async () => {
    mocks.createAdminClient.mockReturnValue(
      mockDb(
        { ...CANCELED_PARTNER, archived_at: "2026-09-14T00:00:00Z" },
        { ...BMF_APP, paid_at: "2026-11-30", paid_booth_entity_id: "booth-1", paid_conference_id: "conf-1" }
      )
    );

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result).toEqual({ success: true, warning: undefined });
    expect(mocks.activateMembershipRenewal).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-rrc", triggeredBy: "conference_checkout" })
    );
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.applicationApprovedEmail).not.toHaveBeenCalled();
  });

  it("leaves the application pending if the org can't be brought back", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb(CANCELED_PARTNER, BMF_APP));
    mocks.transitionMembershipState.mockResolvedValueOnce({ success: false, error: "boom" });

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Failed to bring BMF back: boom/);
    expect(applicationApproved()).toBe(false);
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.attachLoginToContact).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("tells the admin when the invoice failed, and asks the applicant for nothing", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb(CANCELED_PARTNER, BMF_APP));
    mocks.createProgramInvoice.mockRejectedValueOnce(new Error("Stripe timeout"));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    // The merge itself stands: the org is back, in grace and visible.
    expect(result.success).toBe(true);
    expect(applicationApproved()).toBe(true);
    expect(mocks.attachLoginToContact).toHaveBeenCalled();
    expect(result.warning).toMatch(/^Merged into BMF, but the invoice failed: Stripe timeout\. No approval email/);
    expect(result.warning).toMatch(/Revive & bill/);
    expect(mocks.appUpdates.find((u) => u.status === "approved")?.review_notes).toMatch(/but its invoice failed/);
    expect(mocks.setInvoicePayer).not.toHaveBeenCalled();
    expect(mocks.applicationApprovedEmail).not.toHaveBeenCalled();
  });

  it("does not call a sent invoice failed because the receipt address did not update", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb(CANCELED_PARTNER, BMF_APP));
    mocks.setInvoicePayer.mockRejectedValueOnce(new Error("Stripe timeout"));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result).toEqual({ success: true, warning: undefined });
    expect(applicationApproved()).toBe(true);
    expect(mocks.applicationApprovedEmail).toHaveBeenCalled();
  });
});

describe("a failed first invoice is reported, not swallowed", () => {
  it("on a merge into an org with no membership", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: null, type: "Non-Member" }));
    mocks.createProgramInvoice.mockRejectedValueOnce(new Error("no province on file"));

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/no province on file/);
    expect(mocks.applicationApprovedEmail).not.toHaveBeenCalled();
  });

  it("when Stripe refuses to finalize it without throwing", async () => {
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: null, type: "Non-Member" }));
    mocks.finalizeAndSendInvoice.mockResolvedValueOnce({ success: false, error: "No Stripe invoice linked" });

    const result = await mergeApplicationIntoOrganization("app-1", "org-rrc");

    expect(result.warning).toMatch(/No Stripe invoice linked\. No approval email/);
    expect(mocks.setInvoicePayer).not.toHaveBeenCalled();
  });

  it("on an ordinary approval", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({ ok: true, ctx: { userId: "admin-1" } } as never);
    mocks.createAdminClient.mockReturnValue(mockDb({ membership_status: null, type: "Member" }));
    mocks.createProgramInvoice.mockRejectedValueOnce(new Error("no province on file"));

    const result = await approveApplication("app-1", { confirmDuplicates: true, fte: 9000 });

    expect(result.success).toBe(true);
    expect(result.warning).toMatch(/no province on file\. Retry it with Revive & bill/);
  });
});

describe("approveApplication", () => {
  function approvalDb() {
    vi.mocked(requireAdmin).mockResolvedValue({ ok: true, ctx: { userId: "admin-1" } } as never);
    const db = mockDb({ membership_status: null, type: "Member" });
    db.auth.admin.generateLink = vi.fn(async () => ({
      data: { properties: { email_otp: "123456" } },
      error: null,
    }));
    mocks.createAdminClient.mockReturnValue(db);
    return db;
  }

  it("gives the new admin a login linked to the contact the approval wrote, and sends the code", async () => {
    // Sock Rocket, RAINS, Kroeger and every approval since 2026-08-18 were
    // left with no link: the old hand-rolled step skipped it whenever the
    // email lookup found the contact, which it always did.
    const db = approvalDb();
    mocks.attachLoginToContact.mockResolvedValue({
      success: true,
      userId: "user-new",
      isNewAccount: true,
      membership: "created",
      linkedContactId: "person-ken",
    });

    await approveApplication("app-1", { confirmDuplicates: true, fte: 9000 });

    expect(mocks.attachLoginToContact).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "khansen2@rrc.ca",
        role: "org_admin",
        contactId: "person-ken",
      })
    );
    expect(db.auth.admin.generateLink).toHaveBeenCalledWith({ type: "recovery", email: "khansen2@rrc.ca" });
  });

  it("reuses an existing login without sending a surprise reset code", async () => {
    const db = approvalDb();

    await approveApplication("app-1", { confirmDuplicates: true, fte: 9000 });

    expect(mocks.attachLoginToContact).toHaveBeenCalled();
    expect(db.auth.admin.generateLink).not.toHaveBeenCalled();
  });

  it("stops a member with no Student FTE before writing anything", async () => {
    // Georgian Stores, Portage College and Medicine Hat College were each
    // approved with no FTE and billed $1,000, the highest tier.
    approvalDb();

    const result = await approveApplication("app-1", { confirmDuplicates: true });

    expect(result).toMatchObject({ success: false, needsFte: true });
    expect(result.error).toMatch(/Student FTE/);
    expect(mocks.inserts).toEqual([]);
    expect(mocks.appUpdates).toEqual([]);
    expect(mocks.transitionMembershipState).not.toHaveBeenCalled();
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
    expect(mocks.applicationApprovedEmail).not.toHaveBeenCalled();
  });

  it("refuses an FTE that is not a number above zero", async () => {
    approvalDb();

    for (const fte of [0, -5, Number.NaN]) {
      const result = await approveApplication("app-1", { confirmDuplicates: true, fte });
      expect(result).toMatchObject({ success: false, needsFte: true });
    }
    expect(mocks.inserts).toEqual([]);
    expect(mocks.createProgramInvoice).not.toHaveBeenCalled();
  });

  it("shows the duplicate warning first, so a returning school can be merged without an FTE", async () => {
    approvalDb();

    const result = await approveApplication("app-1");

    expect(result.success).toBe(false);
    expect(result.needsFte).toBeUndefined();
    expect(result.duplicates?.map((d) => d.id)).toEqual(["org-rrc"]);
  });

  it("writes the FTE onto the new org before the first invoice is priced", async () => {
    approvalDb();
    mocks.createProgramInvoice.mockImplementationOnce(async () => {
      // Pricing reads organizations.fte, so it must already be on the row.
      const org = mocks.inserts.find((i) => i.table === "organizations");
      expect(org?.values).toMatchObject({ fte: 2271, fte_is_manual_override: true });
      return { id: "inv-1", stripe_invoice_id: "in_123" };
    });

    const result = await approveApplication("app-1", { confirmDuplicates: true, fte: 2271 });

    expect(result).toMatchObject({ success: true });
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.inserts).toContainEqual({
      table: "memberships",
      values: expect.objectContaining({ program_key: "member", fte: 2271 }),
    });
    // The approval's audit row says who set it, and to what.
    expect(mocks.transitionMembershipState).toHaveBeenCalledWith(
      expect.any(String),
      "approved",
      "admin",
      "admin-1",
      "Application approved by admin",
      { student_fte_entered: 2271 }
    );
  });

  it("asks a partner for no FTE, and writes none", async () => {
    vi.mocked(requireAdmin).mockResolvedValue({ ok: true, ctx: { userId: "admin-1" } } as never);
    mocks.createAdminClient.mockReturnValue(
      mockDb(
        { membership_status: null, type: "Vendor Partner" },
        {
          ...APP,
          application_type: "partner",
          application_data: { company_name: "Sock Rocket", website: "https://sockrocket.ca" },
        }
      )
    );

    const result = await approveApplication("app-1", { confirmDuplicates: true });

    expect(result).toMatchObject({ success: true });
    const org = mocks.inserts.find((i) => i.table === "organizations");
    expect(org?.values).not.toHaveProperty("fte");
    expect(mocks.createProgramInvoice).toHaveBeenCalledTimes(1);
  });
});
