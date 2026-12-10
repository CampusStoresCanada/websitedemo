import { beforeEach, describe, expect, it, vi } from "vitest";

const guard = vi.fn();
const createSignedUploadUrl = vi.fn();
const update = vi.fn();
const remove = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({ requireOrgAdminOrSuperAdmin: (id: string) => guard(id) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: {
      from: () => ({
        createSignedUploadUrl,
        remove,
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://cdn.test/organization-images/${path}` } }),
      }),
    },
    from: () => ({ update: (row: unknown) => ({ eq: (_c: string, id: string) => update(row, id) }) }),
  }),
}));

import { createOrganizationImageUpload, recordOrganizationImage } from "./upload-organization-image";

const ORG = "1a5e240b-bf97-4534-93d5-b9b4cfe15bb3";
const OTHER = "f7b3fee0-339f-404a-b77d-ec95f40e8f89";

beforeEach(() => {
  vi.clearAllMocks();
  guard.mockResolvedValue({ ok: true });
  createSignedUploadUrl.mockImplementation(async (path: string) => ({ data: { path, token: "tok" }, error: null }));
  update.mockResolvedValue({ error: null });
});

describe("createOrganizationImageUpload", () => {
  it("authorizes a photo far past the old ~4.5 MB Server Action ceiling", async () => {
    const res = await createOrganizationImageUpload({
      organizationId: ORG,
      imageType: "hero_image",
      contentType: "image/jpeg",
      fileSize: 8 * 1024 * 1024,
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.path).toMatch(new RegExp(`^${ORG}/hero_image_\\d+\\.jpg$`));
  });

  it("says the size and the limit for a file over 10 MB", async () => {
    const res = await createOrganizationImageUpload({
      organizationId: ORG,
      imageType: "hero_image",
      contentType: "image/jpeg",
      fileSize: 12.4 * 1024 * 1024,
    });
    expect(res).toEqual({ success: false, error: "That image is 12.4 MB. The limit is 10 MB." });
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses a type the bucket would refuse", async () => {
    const res = await createOrganizationImageUpload({
      organizationId: ORG,
      imageType: "logo",
      contentType: "image/heic",
      fileSize: 1000,
    });
    expect(res.success).toBe(false);
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses someone who cannot manage the organization", async () => {
    guard.mockResolvedValue({ ok: false, error: "Not authorized for this organization" });
    const res = await createOrganizationImageUpload({
      organizationId: ORG,
      imageType: "logo",
      contentType: "image/png",
      fileSize: 1000,
    });
    expect(res).toEqual({ success: false, error: "Not authorized for this organization" });
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });
});

describe("recordOrganizationImage", () => {
  it("puts the uploaded image's public URL on the organization", async () => {
    const path = `${ORG}/hero_image_1765400000000.jpg`;
    const res = await recordOrganizationImage({ organizationId: ORG, imageType: "hero_image", path });
    expect(res).toEqual({ success: true, data: { url: `https://cdn.test/organization-images/${path}` } });
    expect(update).toHaveBeenCalledWith({ hero_image_url: `https://cdn.test/organization-images/${path}` }, ORG);
  });

  it("will not record another organization's upload", async () => {
    const res = await recordOrganizationImage({
      organizationId: ORG,
      imageType: "logo",
      path: `${OTHER}/logo_1765400000000.png`,
    });
    expect(res.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("will not record a horizontal-logo upload as the square logo", async () => {
    const res = await recordOrganizationImage({
      organizationId: ORG,
      imageType: "logo",
      path: `${ORG}/logo_horizontal_1765400000000.png`,
    });
    expect(res.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("will not record an upload made for a different kind of image", async () => {
    const res = await recordOrganizationImage({
      organizationId: ORG,
      imageType: "logo",
      path: `${ORG}/hero_image_1765400000000.jpg`,
    });
    expect(res.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});
