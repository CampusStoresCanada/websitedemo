import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb } from "@/lib/test/fake-supabase";

/**
 * A staff invite is a 6-digit code, never a link.
 *
 * Supabase's invite link is single-use, and Microsoft's mail scanner opens it
 * within seconds of delivery. Ten people invited in November 2026 had theirs
 * spent before they saw the email.
 */

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  findUserByEmail: vi.fn(),
  sendEmail: vi.fn(),
  accountInviteEmail: vi.fn(),
  enqueueCircleSync: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/supabase/user-lookup", () => ({ findUserByEmail: mocks.findUserByEmail }));
vi.mock("@/lib/identity/lifecycle", () => ({
  ensureKnownPerson: vi.fn(),
  upsertPersonContact: vi.fn(),
  ensurePersonForUser: vi.fn(),
  linkUserToPerson: vi.fn(),
}));
vi.mock("@/lib/circle/sync", () => ({ enqueueCircleSync: mocks.enqueueCircleSync }));
vi.mock("@/lib/circle/config", () => ({
  getAccessGroupIds: vi.fn(() => ({})),
  circleAccessGroupForOrgType: vi.fn(() => null),
}));
vi.mock("@/lib/comms/send", () => ({ sendTransactional: vi.fn(async () => ({})) }));
vi.mock("@/lib/email/send", () => ({
  sendEmail: mocks.sendEmail,
  accountInviteEmail: mocks.accountInviteEmail,
}));

import { provisionOrgLogin } from "../org-login";

function fakeDb(opts: { contactName?: string; code?: string | null } = {}) {
  const fake = makeFakeDb({
    organizations: [{ data: { id: "org-mhc", name: "Medicine Hat College", tenant_id: null, circle_tag_id: null, type: "Member" } }],
    contacts: [{ data: { name: opts.contactName ?? "Lisa Prkusic" } }],
    profiles: [{ data: null }],
    user_organizations: [{ data: null }, { data: null }],
  });
  const code = opts.code === undefined ? "482913" : opts.code;
  const auth = {
    admin: {
      createUser: vi.fn(async () => ({ data: { user: { id: "user-new" } }, error: null })),
      inviteUserByEmail: vi.fn(),
      generateLink: vi.fn(async () =>
        code
          ? { data: { properties: { email_otp: code } }, error: null }
          : { data: null, error: { message: "rate limited" } }
      ),
    },
  };
  mocks.createAdminClient.mockReturnValue({ ...fake.db, auth });
  return auth;
}

const BASE = {
  orgId: "org-mhc",
  email: "LPrkusic@mhc.ab.ca",
  role: "org_admin" as const,
  syncIdentity: false,
  personId: "contact-lisa",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findUserByEmail.mockResolvedValue(null);
  mocks.accountInviteEmail.mockResolvedValue({ subject: "Set up", html: "<p>482913</p>" });
  mocks.sendEmail.mockResolvedValue({ success: true });
});

describe("provisionOrgLogin for a new account", () => {
  it("emails the code the set-up page verifies, and never Supabase's invite link", async () => {
    const auth = fakeDb();

    const result = await provisionOrgLogin(BASE);

    expect(result).toEqual({ success: true, outcome: "invited" });
    expect(auth.admin.inviteUserByEmail).not.toHaveBeenCalled();
    expect(auth.admin.generateLink).toHaveBeenCalledWith({ type: "recovery", email: "lprkusic@mhc.ab.ca" });
    expect(mocks.accountInviteEmail).toHaveBeenCalledWith("Lisa Prkusic", "482913", "lprkusic@mhc.ab.ca");
    expect(mocks.sendEmail).toHaveBeenCalledWith({ to: "lprkusic@mhc.ab.ca", subject: "Set up", html: "<p>482913</p>" });
  });

  it("names the account after the contact, not the address", async () => {
    const auth = fakeDb();
    await provisionOrgLogin(BASE);
    expect(auth.admin.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ user_metadata: { display_name: "Lisa Prkusic" } })
    );
  });

  it("gives Circle the person's name, never their address", async () => {
    fakeDb();
    await provisionOrgLogin(BASE);
    expect(mocks.enqueueCircleSync).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "link_member",
        payload: { email: "lprkusic@mhc.ab.ca", name: "Lisa Prkusic" },
      })
    );
  });

  it("greets nobody by their email address", async () => {
    fakeDb({ contactName: "lprkusic@mhc.ab.ca" });
    await provisionOrgLogin(BASE);
    expect(mocks.accountInviteEmail).toHaveBeenCalledWith("there", "482913", "lprkusic@mhc.ab.ca");
  });

  it("says so when the email does not go out", async () => {
    fakeDb();
    mocks.sendEmail.mockResolvedValue({ success: false, error: "mailbox bounced" });
    const result = await provisionOrgLogin(BASE);
    expect(result.success).toBe(false);
    expect(result.error).toContain("login was created");
    expect(result.error).toContain("mailbox bounced");
  });

  it("says so when no code was issued", async () => {
    fakeDb({ code: null });
    const result = await provisionOrgLogin(BASE);
    expect(result.success).toBe(false);
    expect(result.error).toContain("rate limited");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("sends nothing for a silent account", async () => {
    const auth = fakeDb();
    const result = await provisionOrgLogin({ ...BASE, newAccount: "silent", announce: false });
    expect(result.success).toBe(true);
    expect(auth.admin.generateLink).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("sends no code to someone who already has a login", async () => {
    mocks.findUserByEmail.mockResolvedValue({ id: "user-existing" });
    const auth = fakeDb();
    const result = await provisionOrgLogin(BASE);
    expect(result).toEqual({ success: true, outcome: "added_existing_account" });
    expect(auth.admin.generateLink).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});
