"use server";

import { revalidatePath } from "next/cache";
import { canManageOrganization, requireAdmin, requireAuthenticated, type AuthContext } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadStoreContacts } from "@/lib/actions/benchmarking-respondent";
import { logAuditEventSafe } from "@/lib/ops/audit";
import {
  hotProductsDb,
  loadCurrentShowcase,
  loadExhibitors,
  loadShowcase,
  mySchool,
  photoUrl,
  type School,
  type Showcase,
} from "@/lib/hot-products/data";
import {
  PHOTO_MAX_BYTES,
  PHOTO_TYPES,
  PRESENTER_NAME_MAX,
  PRODUCT_NAME_MAX,
  VENDOR_NAME_MAX,
  WHY_HOT_MAX,
  hotProductGaps,
  parseMarginPercent,
  parsePriceCents,
} from "@/lib/hot-products/rules";

type Result<T> = { success: true; data: T } | { success: false; error: string };

const MEMBERS_ONLY = "The Hot Products Showcase is for CSC member stores.";

/** Saved state the form needs back after every save. */
export type SavedHotProduct = { completedAt: string | null; photoUrl: string | null };

type Gate =
  | { ok: true; ctx: AuthContext; school: School; showcase: Showcase; row: Record<string, unknown> & { id: string } }
  | { ok: false; error: string };

/** This person's school owns this product, and the showcase hasn't started. */
async function editableProduct(productId: string): Promise<Gate> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { ok: false, error: auth.error };
  const school = await mySchool(auth.ctx);
  if (!school) return { ok: false, error: MEMBERS_ONLY };
  const { data: row } = await hotProductsDb()
    .from("hot_products")
    .select("*")
    .eq("id", productId)
    .eq("organization_id", school.id)
    .is("withdrawn_at", null)
    .maybeSingle();
  if (!row) return { ok: false, error: "That product is no longer in the showcase." };
  const showcase = await loadShowcase(row.showcase_id as string);
  if (!showcase) return { ok: false, error: "That showcase no longer exists." };
  if (new Date() >= new Date(showcase.startsAt)) {
    return { ok: false, error: "The showcase has started, so products can't be changed." };
  }
  return { ok: true, ctx: auth.ctx, school, showcase, row };
}

/**
 * Write one or more columns, then settle whether the entry is finished.
 *
 * `completed_at` is the school's place in line. It is set the moment the last
 * question is answered, kept through later edits, and cleared if an answer is
 * taken away, so an empty entry can't hold an early place.
 */
async function write(productId: string, patch: Record<string, unknown>): Promise<Result<SavedHotProduct>> {
  const db = hotProductsDb();
  const now = new Date().toISOString();
  const { data: saved, error } = await db
    .from("hot_products")
    .update({ ...patch, updated_at: now })
    .eq("id", productId)
    .select("*")
    .single();
  if (error || !saved) return { success: false, error: error?.message ?? "That didn't save." };

  const finished =
    hotProductGaps({
      presenterName: saved.presenter_name,
      productName: saved.product_name,
      photoPath: saved.photo_path,
      vendorOrganizationId: saved.vendor_organization_id,
      vendorName: saved.vendor_name,
      priceCents: saved.price_cents,
      marginPercent: saved.margin_percent === null ? null : Number(saved.margin_percent),
      whyHot: saved.why_hot,
    }).length === 0;

  let completedAt = saved.completed_at as string | null;
  if (finished !== (completedAt !== null)) {
    completedAt = finished ? now : null;
    const { error: stampError } = await db
      .from("hot_products")
      .update({ completed_at: completedAt })
      .eq("id", productId);
    if (stampError) return { success: false, error: stampError.message };
  }
  return { success: true, data: { completedAt, photoUrl: photoUrl(saved.photo_path) } };
}

/** Sign up: a place in the showcase, with the person signing up as presenter. */
export async function createHotProduct(): Promise<Result<{ id: string }>> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  const school = await mySchool(auth.ctx);
  if (!school) return { success: false, error: MEMBERS_ONLY };
  const showcase = await loadCurrentShowcase();
  if (!showcase || new Date() >= new Date(showcase.startsAt)) {
    return { success: false, error: "There's no showcase open for sign-up right now." };
  }

  const { contacts, youContactId } = await loadStoreContacts(school.id);
  const you = contacts.find((c) => c.id === youContactId);
  const { data, error } = await hotProductsDb()
    .from("hot_products")
    .insert({
      showcase_id: showcase.id,
      organization_id: school.id,
      presenter_contact_id: you?.id ?? null,
      presenter_name: you?.name ?? null,
      signed_up_by: auth.ctx.userId,
    })
    .select("id")
    .single();
  if (error || !data) return { success: false, error: error?.message ?? "That didn't save." };
  revalidatePath("/hot-products");
  return { success: true, data: { id: data.id as string } };
}

export type HotProductSave =
  | { field: "presenter"; contactId: string | null; name: string }
  | { field: "productName"; value: string }
  | { field: "vendor"; organizationId: string | null; name: string }
  | { field: "price"; value: string }
  | { field: "margin"; value: string }
  | { field: "whyHot"; value: string }
  | { field: "useOnStorePage"; value: boolean };

const text = (value: unknown, max: number): string | null => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed.slice(0, max) : null;
};

export async function saveHotProduct(productId: string, save: HotProductSave): Promise<Result<SavedHotProduct>> {
  const gate = await editableProduct(productId);
  if (!gate.ok) return { success: false, error: gate.error };

  switch (save.field) {
    case "presenter": {
      if (!save.contactId) {
        return write(productId, { presenter_contact_id: null, presenter_name: text(save.name, PRESENTER_NAME_MAX) });
      }
      // Someone on this school's own list, by the name it carries there.
      const { contacts } = await loadStoreContacts(gate.school.id);
      const person = contacts.find((c) => c.id === save.contactId);
      if (!person) return { success: false, error: "That person isn't on your store's list." };
      return write(productId, { presenter_contact_id: person.id, presenter_name: person.name });
    }
    case "productName":
      return write(productId, { product_name: text(save.value, PRODUCT_NAME_MAX) });
    case "vendor": {
      if (!save.organizationId) {
        return write(productId, { vendor_organization_id: null, vendor_name: text(save.name, VENDOR_NAME_MAX) });
      }
      const exhibitors = await loadExhibitors(gate.showcase.conferenceId);
      if (!exhibitors.some((e) => e.organizationId === save.organizationId)) {
        return { success: false, error: "That vendor isn't on the exhibitor list. Type the name instead." };
      }
      return write(productId, { vendor_organization_id: save.organizationId, vendor_name: null });
    }
    case "price": {
      const cents = parsePriceCents(save.value);
      if (save.value.trim() && cents === null) return { success: false, error: "Enter the price like 39.95." };
      return write(productId, { price_cents: cents });
    }
    case "margin": {
      const percent = parseMarginPercent(save.value);
      if (save.value.trim() && percent === null) return { success: false, error: "Enter the margin as a percent, like 50." };
      return write(productId, { margin_percent: percent });
    }
    case "whyHot":
      return write(productId, { why_hot: text(save.value, WHY_HOT_MAX) });
    case "useOnStorePage":
      // It ends up on the store's page, so it is the page admin's to offer.
      if (!canManageOrganization(gate.ctx, gate.school.id)) {
        return { success: false, error: "Only your store's page admin can choose that." };
      }
      return write(productId, { use_on_store_page: save.value === true });
    default:
      return { success: false, error: "That isn't one of the questions." };
  }
}

/** Only a path this product's own upload could have produced. */
const photoPrefix = (schoolId: string, productId: string) => `${schoolId}/hot_product_${productId}_`;

/**
 * Authorize a photo and hand back a single-use URL the browser uploads to
 * directly. The bytes never pass through a Server Action.
 */
export async function createHotProductPhotoUpload(params: {
  productId: string;
  fileName: string;
  contentType: string;
  fileSize: number;
}): Promise<Result<{ path: string; token: string }>> {
  const gate = await editableProduct(params.productId);
  if (!gate.ok) return { success: false, error: gate.error };
  if (!(PHOTO_TYPES as readonly string[]).includes(params.contentType)) {
    return { success: false, error: "Photos can be JPG, PNG or WebP." };
  }
  if (params.fileSize > PHOTO_MAX_BYTES) {
    return {
      success: false,
      error: `That photo is ${(params.fileSize / 1024 / 1024).toFixed(1)}MB. The limit is 10MB.`,
    };
  }
  const ext = params.contentType === "image/png" ? "png" : params.contentType === "image/webp" ? "webp" : "jpg";
  const path = `${photoPrefix(gate.school.id, params.productId)}${Date.now()}.${ext}`;
  const { data, error } = await createAdminClient().storage.from("organization-images").createSignedUploadUrl(path);
  if (error || !data) return { success: false, error: error?.message ?? "Could not start the upload." };
  return { success: true, data: { path: data.path, token: data.token } };
}

/** Record the photo once the browser's upload has landed. */
export async function recordHotProductPhoto(productId: string, path: string): Promise<Result<SavedHotProduct>> {
  const gate = await editableProduct(productId);
  if (!gate.ok) return { success: false, error: gate.error };
  if (!path.startsWith(photoPrefix(gate.school.id, productId))) {
    return { success: false, error: "That upload doesn't belong to this product." };
  }
  return write(productId, { photo_path: path });
}

/** Take a product out of the showcase. The row stays, so it can be put back by hand. */
export async function withdrawHotProduct(productId: string): Promise<Result<null>> {
  const gate = await editableProduct(productId);
  if (!gate.ok) return { success: false, error: gate.error };
  const { error } = await hotProductsDb()
    .from("hot_products")
    .update({ withdrawn_at: new Date().toISOString() })
    .eq("id", productId);
  if (error) return { success: false, error: error.message };
  await logAuditEventSafe({
    action: "hot_product_withdrawn",
    entityType: "hot_product",
    entityId: productId,
    actorId: gate.ctx.userId,
    actorType: "user",
    details: { organizationId: gate.school.id, productName: gate.row.product_name ?? null },
  });
  revalidatePath("/hot-products");
  return { success: true, data: null };
}

/** Staff: which event people RSVP to, and where members join. */
export async function saveShowcaseSettings(params: {
  showcaseId: string;
  eventId: string | null;
  joinUrl: string;
}): Promise<Result<null>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const joinUrl = params.joinUrl.trim();
  if (joinUrl && !/^https:\/\/\S+$/.test(joinUrl)) {
    return { success: false, error: "The join link has to start with https://" };
  }
  const before = await loadShowcase(params.showcaseId);
  if (!before) return { success: false, error: "That showcase no longer exists." };
  const { error } = await hotProductsDb()
    .from("hot_product_showcases")
    .update({ event_id: params.eventId, join_url: joinUrl || null, updated_at: new Date().toISOString() })
    .eq("id", params.showcaseId);
  if (error) return { success: false, error: error.message };
  await logAuditEventSafe({
    action: "hot_product_showcase_settings",
    entityType: "hot_product_showcase",
    entityId: params.showcaseId,
    actorId: auth.ctx.userId,
    actorType: "user",
    details: { eventId: { from: before.eventId, to: params.eventId }, joinUrlSet: !!joinUrl },
  });
  revalidatePath("/admin/hot-products");
  revalidatePath("/hot-products");
  return { success: true, data: null };
}
