/**
 * The rules for an organization's own images (hero, logos, product overlay):
 * which kinds exist, which column each one fills, and what the
 * `organization-images` bucket accepts.
 *
 * Pure module, so the upload dialogs and the server actions read the same
 * numbers. ⚠️ A "use server" module may only export async functions, which is
 * why these live here and not beside the actions.
 */

export const ORG_IMAGE_TYPES = ["hero_image", "logo", "logo_horizontal", "product_overlay"] as const;
export type OrgImageType = (typeof ORG_IMAGE_TYPES)[number];

/** The organizations column each kind of image fills. */
export const ORG_IMAGE_COLUMN: Record<OrgImageType, "hero_image_url" | "logo_url" | "logo_horizontal_url" | "product_overlay_url"> = {
  hero_image: "hero_image_url",
  logo: "logo_url",
  logo_horizontal: "logo_horizontal_url",
  product_overlay: "product_overlay_url",
};

/** Matches the bucket's `allowed_mime_types`. */
export const ORG_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/svg+xml"] as const;

/**
 * The bucket's own `file_size_limit` (10 MB), which is the limit that is
 * actually enforced, so it is the one the dialogs promise.
 */
export const ORG_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

const EXTENSION: Record<(typeof ORG_IMAGE_MIME_TYPES)[number], string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

export function isOrgImageMimeType(contentType: string): contentType is (typeof ORG_IMAGE_MIME_TYPES)[number] {
  return (ORG_IMAGE_MIME_TYPES as readonly string[]).includes(contentType);
}

export function orgImageExtension(contentType: (typeof ORG_IMAGE_MIME_TYPES)[number]): string {
  return EXTENSION[contentType];
}

/** Where an organization's images of one kind are stored. A recorded path must start with this. */
export function orgImagePathPrefix(organizationId: string, imageType: OrgImageType): string {
  return `${organizationId.replace(/[^a-zA-Z0-9-]/g, "")}/${imageType}_`;
}

/**
 * True when `path` is one this organization's upload of this kind would have
 * been given. Exact, so `logo_` never matches a `logo_horizontal_` upload.
 */
export function isOrgImagePath(organizationId: string, imageType: OrgImageType, path: string): boolean {
  const prefix = orgImagePathPrefix(organizationId, imageType);
  if (!path.startsWith(prefix)) return false;
  return /^\d+\.(jpg|png|webp|gif|svg)$/.test(path.slice(prefix.length));
}

export function formatMegabytes(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}
