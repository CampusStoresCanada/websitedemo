import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A text attachment reaches Resend as its own bytes.
 *
 * Resend takes a string `content` to be base64. CANCOLL's first invoice
 * (2026-12-01) passed its CSV as a string, so the file that arrived was
 * Buffer.from(csv, "base64"): 2,524 bytes of noise. The board action-item .ics
 * is a string too. Its May and August 2026 emails arrived intact, so it does not
 * ruin every file, and nothing here relies on which. sendEmail now hands Resend
 * a Buffer either way.
 */

const { emailsSendMock } = vi.hoisted(() => ({ emailsSendMock: vi.fn() }));

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: emailsSendMock };
  },
}));
vi.mock("@/lib/comms/suppressions", () => ({
  loadHardBouncedEmails: async () => new Set<string>(),
  normalizeEmail: (e: string) => e.trim().toLowerCase(),
}));
vi.mock("../layout", () => ({ wrapEmailBody: async (html: string) => html }));
vi.mock("@/lib/sponsorship/email-sponsors", () => ({ loadEmailSponsors: async () => [] }));
vi.mock("@/lib/data", () => ({
  getPlatformIdentity: async () => ({ clientName: "CSC", clientDomain: "campusstores.ca" }),
}));

const { sendEmail } = await import("../send");
const { buildActionIcs } = await import("@/lib/board/action-ics");

async function sentAttachments(attachments?: Array<{ filename: string; content: string | Buffer }>) {
  const res = await sendEmail({ to: "someone@example.com", subject: "s", html: "<p>h</p>", attachments });
  expect(res.success).toBe(true);
  expect(emailsSendMock).toHaveBeenCalledTimes(1);
  return emailsSendMock.mock.calls[0][0].attachments;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.DEV_EMAIL_INTERCEPT;
  emailsSendMock.mockResolvedValue({ data: { id: "m1" }, error: null });
});

describe("sendEmail attachments", () => {
  it("sends a string as a Buffer holding the same text", async () => {
    // Accents and a byte-order mark: what a report of Canadian schools contains.
    const csv = '﻿Institution,Amount\r\n"Université de Montréal","$1,234.00"\r\n';
    const [sent] = await sentAttachments([{ filename: "report.csv", content: csv }]);

    expect(sent.filename).toBe("report.csv");
    expect(Buffer.isBuffer(sent.content)).toBe(true);
    expect(sent.content.toString("utf8")).toBe(csv);
  });

  it("does not decode a string that happens to be valid base64", async () => {
    const [sent] = await sentAttachments([{ filename: "a.txt", content: "QUJD" }]);

    expect(Buffer.isBuffer(sent.content)).toBe(true);
    expect(sent.content.toString("utf8")).toBe("QUJD");
  });

  it("sends the board action-item .ics as its own text", async () => {
    const ics = buildActionIcs({
      id: "11111111-1111-1111-1111-111111111111",
      title: "Révision du budget",
      description: null,
      dueDate: "2026-12-15",
      status: "open",
      completeToken: "token",
      createdAt: "2026-12-01 10:00:00",
    });
    const [sent] = await sentAttachments([{ filename: "csc-action.ics", content: ics }]);

    expect(Buffer.isBuffer(sent.content)).toBe(true);
    expect(sent.content.toString("utf8")).toBe(ics);
  });

  it("passes a Buffer through unchanged", async () => {
    // Bytes that are not valid UTF-8, so any text round trip would damage them.
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80]);
    const [sent] = await sentAttachments([{ filename: "a.pdf", content: pdf }]);

    expect(sent.content).toBe(pdf);
  });

  it("sends no attachments when there are none", async () => {
    expect(await sentAttachments()).toBeUndefined();
  });
});
