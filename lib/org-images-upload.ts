"use client";

import { createClient } from "@/lib/supabase/client";
import { createOrganizationImageUpload, recordOrganizationImage } from "@/lib/actions/upload-organization-image";
import type { OrgImageType } from "@/lib/org-images";

/**
 * Put an image on an organization: authorize it, send it straight from the
 * browser to storage, then record it. The one way every dialog uploads an
 * organization image, so none of them carries the bytes through a Server
 * Action again (see createOrganizationImageUpload).
 */
export async function uploadOrganizationImageFile(params: {
  organizationId: string;
  imageType: OrgImageType;
  file: Blob;
}): Promise<{ success: true; url: string } | { success: false; error: string }> {
  const contentType = params.file.type;
  const authorized = await createOrganizationImageUpload({
    organizationId: params.organizationId,
    imageType: params.imageType,
    contentType,
    fileSize: params.file.size,
  });
  if (!authorized.success) return authorized;

  const { error: uploadError } = await createClient()
    .storage.from("organization-images")
    .uploadToSignedUrl(authorized.data.path, authorized.data.token, params.file, { contentType });
  if (uploadError) return { success: false, error: uploadError.message || "The upload did not go through." };

  const recorded = await recordOrganizationImage({
    organizationId: params.organizationId,
    imageType: params.imageType,
    path: authorized.data.path,
  });
  if (!recorded.success) return recorded;
  return { success: true, url: recorded.data.url };
}
