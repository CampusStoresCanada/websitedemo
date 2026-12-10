import { beforeEach, describe, expect, it, vi } from "vitest";

const guard = vi.fn();
const createSignedUploadUrl = vi.fn();

vi.mock("@/lib/auth/guards", () => ({ requireAdmin: () => guard() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: {
      from: (bucket: string) => ({
        createSignedUploadUrl,
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://cdn.test/${bucket}/${path}` } }),
      }),
    },
  }),
}));

import { createCommsImageUpload } from "./upload-comms-image";

const STAFF = "fc700ce4-03a3-46d6-8d84-dc72ee6e0663";

beforeEach(() => {
  vi.clearAllMocks();
  guard.mockResolvedValue({ ok: true, ctx: { userId: STAFF } });
  createSignedUploadUrl.mockImplementation(async (path: string) => ({ data: { path, token: "tok" }, error: null }));
});

describe("createCommsImageUpload", () => {
  it("authorizes an image past the old ~4.5 MB Server Action ceiling, with its public URL", async () => {
    const res = await createCommsImageUpload({ contentType: "image/png", fileSize: 4.9 * 1024 * 1024 });
    if ("error" in res) throw new Error(res.error);
    expect(res.path).toMatch(new RegExp(`^${STAFF}/\\d+\\.png$`));
    expect(res.token).toBe("tok");
    expect(res.url).toBe(`https://cdn.test/comms-content/${res.path}`);
  });

  it("says the size and the limit for a file over 5 MB", async () => {
    const res = await createCommsImageUpload({ contentType: "image/jpeg", fileSize: 6.2 * 1024 * 1024 });
    expect(res).toEqual({ error: "That image is 6.2 MB. The limit is 5 MB." });
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses SVG and other types mail clients would not show", async () => {
    for (const contentType of ["image/svg+xml", "image/heic", "application/pdf"]) {
      expect(await createCommsImageUpload({ contentType, fileSize: 1000 })).toEqual({
        error: "Images can be JPEG, PNG, WebP or GIF.",
      });
    }
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses anyone who is not staff", async () => {
    guard.mockResolvedValue({ ok: false, error: "nope" });
    expect(await createCommsImageUpload({ contentType: "image/jpeg", fileSize: 1000 })).toEqual({ error: "Not authorized" });
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("names the file by type, not by whatever the browser called it", async () => {
    const res = await createCommsImageUpload({ contentType: "image/jpeg", fileSize: 1000 });
    if ("error" in res) throw new Error(res.error);
    expect(res.path).toMatch(/\.jpg$/);
  });
});
