"use server";

import { revalidatePath } from "next/cache";
import { requireOrgAdminOrSuperAdmin } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  ORG_IMAGE_COLUMN,
  ORG_IMAGE_MAX_BYTES,
  ORG_IMAGE_TYPES,
  formatMegabytes,
  isOrgImageMimeType,
  isOrgImagePath,
  orgImageExtension,
  orgImagePathPrefix,
  type OrgImageType,
} from "@/lib/org-images";

const BUCKET = "organization-images";

type Result<T> = { success: true; data: T } | { success: false; error: string };

/**
 * Authorize an organization image and hand back a single-use URL the browser
 * uploads to directly. Record it with recordOrganizationImage once it lands.
 *
 * ⛔ The bytes must not travel through a Server Action. This used to take the
 * whole image as a base64 data URL argument, which put it inside the action's
 * request body. That body is capped (`serverActions.bodySizeLimit`, 6mb in
 * next.config.ts) and base64 inflates a file by a third, so anything past about
 * 4.5 MB failed while the dialog promised 10 MB. Hype and Vice could not add a
 * photo to their listing (2026-12-09). Same fault, same fix, as partner
 * documents (upload-partner-document.ts) and Hot Products photos.
 *
 * Who may upload, where it lands and what type it is are still decided here.
 * The bucket's own size limit and type list are the enforcement.
 */
export async function createOrganizationImageUpload(params: {
  organizationId: string;
  imageType: OrgImageType;
  contentType: string;
  /** Declared by the browser, used only for the friendly error. */
  fileSize: number;
}): Promise<Result<{ path: string; token: string }>> {
  const auth = await requireOrgAdminOrSuperAdmin(params.organizationId);
  if (!auth.ok) return { success: false, error: auth.error };

  if (!(ORG_IMAGE_TYPES as readonly string[]).includes(params.imageType)) {
    return { success: false, error: `Invalid image type: ${params.imageType}` };
  }
  if (!isOrgImageMimeType(params.contentType)) {
    return { success: false, error: "Images can be JPEG, PNG, WebP, GIF or SVG." };
  }
  if (params.fileSize > ORG_IMAGE_MAX_BYTES) {
    return {
      success: false,
      error: `That image is ${formatMegabytes(params.fileSize)}. The limit is ${formatMegabytes(ORG_IMAGE_MAX_BYTES)}.`,
    };
  }

  const path = `${orgImagePathPrefix(params.organizationId, params.imageType)}${Date.now()}.${orgImageExtension(params.contentType)}`;
  const { data, error } = await createAdminClient().storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data) {
    console.error("[upload-organization-image] signed url failed", error);
    return { success: false, error: error?.message ?? "Could not start the upload." };
  }
  return { success: true, data: { path: data.path, token: data.token } };
}

/** Put an uploaded image on the organization, once the browser's upload has landed. */
export async function recordOrganizationImage(params: {
  organizationId: string;
  imageType: OrgImageType;
  path: string;
}): Promise<Result<{ url: string }>> {
  const auth = await requireOrgAdminOrSuperAdmin(params.organizationId);
  if (!auth.ok) return { success: false, error: auth.error };

  const column = ORG_IMAGE_COLUMN[params.imageType];
  if (!column) return { success: false, error: `Invalid image type: ${params.imageType}` };
  if (!isOrgImagePath(params.organizationId, params.imageType, params.path)) {
    return { success: false, error: "That upload doesn't belong to this organization." };
  }

  const db = createAdminClient();
  const url = db.storage.from(BUCKET).getPublicUrl(params.path).data.publicUrl;

  const { error } = await db.from("organizations").update({ [column]: url }).eq("id", params.organizationId);
  if (error) {
    console.error("[upload-organization-image] update failed", error);
    await db.storage.from(BUCKET).remove([params.path]);
    return { success: false, error: error.message };
  }

  // Bust the Next.js route cache so router.refresh() shows the new image
  // immediately (and onboarding callouts re-evaluate against the new value).
  revalidatePath("/", "layout");
  return { success: true, data: { url } };
}
