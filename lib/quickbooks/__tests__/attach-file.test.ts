import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { value: "token" } }) }) }), upsert: async () => ({}) }),
  }),
}));
vi.mock("@/lib/ops/alerts", () => ({ raiseAlertIfNotOpen: vi.fn() }));

import { attachFileToQBBill } from "../client";

const file = { name: "Hotel - folio.pdf", contentType: "application/pdf", note: "CSC receipt r1", data: new Uint8Array([1, 2, 3]) };
let reply: () => Response;
let sent: { url: string; init: RequestInit } | null;

beforeEach(() => {
  vi.stubEnv("QUICKBOOKS_CLIENT_ID", "x");
  vi.stubEnv("QUICKBOOKS_CLIENT_SECRET", "x");
  vi.stubEnv("QUICKBOOKS_REALM_ID", "1");
  sent = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.includes("oauth")) return Response.json({ access_token: "a", refresh_token: "token", expires_in: 3600 });
    sent = { url, init };
    return reply();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("attaching a file to a Bill", () => {
  it("sends the file with what it belongs to", async () => {
    reply = () => Response.json({ AttachableResponse: [{ Attachable: { Id: "5" } }] });
    await attachFileToQBBill("900", file);
    expect(sent!.url).toContain("/v3/company/1/upload");
    const form = sent!.init.body as FormData;
    expect(JSON.parse(await (form.get("file_metadata_01") as File).text())).toEqual({
      AttachableRef: [{ EntityRef: { type: "Bill", value: "900" }, IncludeOnSend: false }],
      FileName: "Hotel - folio.pdf",
      ContentType: "application/pdf",
      Note: "CSC receipt r1",
    });
    const content = form.get("file_content_01") as File;
    expect([content.name, content.type, content.size]).toEqual(["Hotel - folio.pdf", "application/pdf", 3]);
  });

  it("fails when QuickBooks refuses the file inside a 200", async () => {
    reply = () => Response.json({ AttachableResponse: [{ Fault: { Error: [{ Message: "unsupported" }] } }] });
    await expect(attachFileToQBBill("900", file)).rejects.toMatchObject({ retryable: false, message: expect.stringContaining("unsupported") });
  });

  it("asks for a retry when QuickBooks is down", async () => {
    reply = () => new Response("bad gateway", { status: 502 });
    await expect(attachFileToQBBill("900", file)).rejects.toMatchObject({ retryable: true });
  });
});
