import { describe, expect, it, vi, beforeEach } from "vitest";
import { callsFor, makeFakeDb } from "@/lib/test/fake-supabase";

/**
 * A website form message emails the support address, with reply-to set to
 * the sender. Until 2026-12-02 it was only saved, and nothing told anyone.
 */

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  triggerAutomation: vi.fn(),
  getPlatformIdentity: vi.fn(),
  screenContactMessage: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/auth/guards", () => ({ getOptionalAuthContext: vi.fn(async () => null) }));
vi.mock("@/lib/comms/automation", () => ({ triggerAutomation: mocks.triggerAutomation }));
vi.mock("@/lib/data", () => ({ getPlatformIdentity: mocks.getPlatformIdentity }));
vi.mock("@/lib/contact/spam", () => ({ screenContactMessage: mocks.screenContactMessage }));

import { submitContactInquiry } from "../contact";

const FORM = {
  subject: "events",
  name: "Kurt <b>Bomke</b>",
  email: "BomkeKurt@Example.com",
  organization: "Lake Shirts & Co",
  message: "Dates and costs?\nThe join link errors.",
  is_idn: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  const fake = makeFakeDb({ contact_inquiries: [{ data: { id: "inq-1" } }] });
  mocks.createAdminClient.mockReturnValue(fake.db);
  mocks.getPlatformIdentity.mockResolvedValue({ supportEmail: "info@campusstores.ca" });
  mocks.triggerAutomation.mockResolvedValue({ status: "sent", campaignId: "camp-1" });
  mocks.screenContactMessage.mockResolvedValue({ hold: false });
});

describe("submitContactInquiry", () => {
  it("emails the support address only, replying to the sender, with the message escaped", async () => {
    const result = await submitContactInquiry(FORM);

    expect(result).toEqual({ success: true });
    expect(mocks.triggerAutomation).toHaveBeenCalledTimes(1);
    const call = mocks.triggerAutomation.mock.calls[0][0];
    expect(call.templateKey).toBe("contact_inquiry_received");
    expect(call.triggerSource).toBe("contact_form");
    expect(call.triggerEventKey).toBe("contact_inquiry:inq-1");
    expect(call.audience).toEqual({ type: "custom_emails", filters: { emails: ["info@campusstores.ca"] } });
    expect(call.replyTo).toBe("bomkekurt@example.com");
    expect(call.variableValues.sender_name_plain).toBe("Kurt <b>Bomke</b>");
    expect(call.variableValues.sender_name).toBe("Kurt &lt;b&gt;Bomke&lt;/b&gt;");
    expect(call.variableValues.sender_org_line).toBe(", Lake Shirts &amp; Co");
    expect(call.variableValues.inquiry_subject).toBe("Events &amp; conference");
    expect(call.variableValues.message_html).toBe("Dates and costs?<br>The join link errors.");
  });

  it("still succeeds when the email fails, because the message is saved", async () => {
    mocks.triggerAutomation.mockRejectedValue(new Error("resend down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(submitContactInquiry(FORM)).resolves.toEqual({ success: true });
    errors.mockRestore();
  });

  it("sends nothing when the message could not be saved", async () => {
    const fake = makeFakeDb({ contact_inquiries: [{ data: null, error: { message: "boom" } }] });
    mocks.createAdminClient.mockReturnValue(fake.db);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await submitContactInquiry(FORM);

    expect(result.success).toBe(false);
    expect(mocks.triggerAutomation).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("saves a held message as spam with the reason, and emails nobody", async () => {
    const fake = makeFakeDb({ contact_inquiries: [{ data: { id: "inq-1" } }, { data: null }] });
    mocks.createAdminClient.mockReturnValue(fake.db);
    mocks.screenContactMessage.mockResolvedValue({ hold: true, reason: "Sells SEO to CSC" });

    const result = await submitContactInquiry(FORM);

    // The sender sees the same thing either way.
    expect(result).toEqual({ success: true });
    expect(mocks.triggerAutomation).not.toHaveBeenCalled();
    const calls = callsFor(fake.recorded, "contact_inquiries");
    expect(calls.find((c) => c.method === "insert")?.args[0]).toMatchObject({ status: "new" });
    expect(calls.find((c) => c.method === "update")?.args[0]).toEqual({
      status: "spam",
      spam_reason: "Sells SEO to CSC",
    });
  });

  it("screens only after the message is saved, and says the sender is not signed in", async () => {
    await submitContactInquiry(FORM);

    expect(mocks.screenContactMessage).toHaveBeenCalledWith(
      expect.objectContaining({ signedIn: false, isIdn: false, organization: "Lake Shirts & Co" }),
    );
    expect(mocks.triggerAutomation).toHaveBeenCalledTimes(1);
  });

  it("does not screen a message that could not be saved", async () => {
    const fake = makeFakeDb({ contact_inquiries: [{ data: null, error: { message: "boom" } }] });
    mocks.createAdminClient.mockReturnValue(fake.db);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await submitContactInquiry(FORM);

    expect(mocks.screenContactMessage).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
