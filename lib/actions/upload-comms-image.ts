"use server";

import { requireAdmin } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatMegabytes, orgImageExtension } from "@/lib/org-images";

const BUCKET = "comms-content";
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type CommsImageMimeType = (typeof ALLOWED)[number];

const isAllowed = (contentType: string): contentType is CommsImageMimeType =>
  (ALLOWED as readonly string[]).includes(contentType);

/**
 * Authorize an image for a comms email and hand back a single-use URL the
 * browser uploads to directly, with the public URL it will have once it lands.
 * Images are publicly hosted because mail clients fetch them straight from
 * storage, not through the app.
 *
 * ⛔ The bytes must not travel through a Server Action. This used to take the
 * file as FormData, which put it in the action's request body, and Vercel caps
 * that at about 4.5 MB: an image between there and the 5 MB this allows failed,
 * and the editor's Upload button stayed on "Uploading…". Same fault and fix as
 * organization images (upload-organization-image.ts, 2026-12-10).
 */
export async function createCommsImageUpload(params: {
  contentType: string;
  /** Declared by the browser, used only for the friendly error. */
  fileSize: number;
}): Promise<{ path: string; token: string; url: string } | { error: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { error: "Not authorized" };

  if (!isAllowed(params.contentType)) return { error: "Images can be JPEG, PNG, WebP or GIF." };
  if (params.fileSize > MAX_BYTES) {
    return { error: `That image is ${formatMegabytes(params.fileSize)}. The limit is ${formatMegabytes(MAX_BYTES)}.` };
  }

  const path = `${auth.ctx.userId}/${Date.now()}.${orgImageExtension(params.contentType)}`;
  const db = createAdminClient();
  const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data) {
    console.error("[upload-comms-image] signed url failed", error);
    return { error: "Could not start the upload." };
  }
  const { data: publicUrl } = db.storage.from(BUCKET).getPublicUrl(data.path);
  return { path: data.path, token: data.token, url: publicUrl.publicUrl };
}
