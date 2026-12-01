"use server";

import { requireAdmin } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";

interface UploadFloorPlanImageParams {
  conferenceId: string;
  /** The room the picture is of. Omitted only by a conference with no rooms of its own. */
  surfaceId?: string | null;
  fileData: string; // Base64 encoded file data
  fileName: string;
  contentType: string;
}

interface UploadFloorPlanImageResult {
  success: boolean;
  url?: string;
  error?: string;
}

const ALLOWED_TYPES = ["image/svg+xml", "image/png", "image/jpeg", "image/webp"];

type Db = ReturnType<typeof createAdminClient>;

/**
 * Put a picture (or none) behind one room.
 *
 * The conference's own floor_plan_url is the same picture as its main room's,
 * kept for the pages that read it. It follows when the room being changed is
 * the one it mirrors, and only then: a picture of a second room must never
 * replace the trade show hall.
 */
async function setPicture(
  db: Db,
  conferenceId: string,
  surfaceId: string | null,
  url: string | null
): Promise<{ previousUrl: string | null; error: string | null }> {
  const { data: conf, error: confError } = await db
    .from("conference_instances").select("floor_plan_url").eq("id", conferenceId).maybeSingle();
  if (confError) return { previousUrl: null, error: confError.message };
  const conferenceUrl = conf?.floor_plan_url ?? null;

  let previousUrl = conferenceUrl;
  let mirrored = true;
  if (surfaceId) {
    const { data: surfaces, error } = await db
      .from("conference_entities").select("id, attributes")
      .eq("conference_id", conferenceId).eq("kind", "floorplan");
    if (error) return { previousUrl: null, error: error.message };
    const surface = (surfaces ?? []).find((s) => s.id === surfaceId);
    if (!surface) return { previousUrl: null, error: "That room is not part of this conference." };
    const attributes = (surface.attributes ?? {}) as Record<string, unknown>;
    const own = typeof attributes.image_url === "string" ? attributes.image_url : null;
    mirrored = own ? own === conferenceUrl : (surfaces ?? []).length === 1;
    previousUrl = own ?? (mirrored ? conferenceUrl : null);
    const rest = { ...attributes };
    delete rest.image_url;
    const { error: writeError } = await db
      .from("conference_entities")
      .update({ attributes: (url ? { ...rest, image_url: url } : rest) as never })
      .eq("id", surfaceId);
    if (writeError) return { previousUrl, error: writeError.message };
  }
  if (mirrored) {
    const { error } = await db.from("conference_instances").update({ floor_plan_url: url }).eq("id", conferenceId);
    if (error) return { previousUrl, error: error.message };
  }
  return { previousUrl, error: null };
}

export async function uploadFloorPlanImage({
  conferenceId,
  surfaceId = null,
  fileData,
  fileName,
  contentType,
}: UploadFloorPlanImageParams): Promise<UploadFloorPlanImageResult> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  if (!ALLOWED_TYPES.includes(contentType)) {
    return {
      success: false,
      error: `Invalid file type: ${contentType}. Allowed: ${ALLOWED_TYPES.join(", ")}`,
    };
  }

  const base64Data = fileData.replace(/^data:[^;]+;base64,/, "");
  const buffer = Buffer.from(base64Data, "base64");

  if (buffer.length > 10 * 1024 * 1024) {
    return { success: false, error: "File size exceeds 10MB limit" };
  }

  const db = createAdminClient();

  const fileExtension = fileName.split(".").pop() || "svg";
  const timestamp = Date.now();
  const filePath = `floor-plans/${conferenceId}/floor_plan_${timestamp}.${fileExtension}`;

  const { error: uploadError } = await db.storage
    .from("event-content")
    .upload(filePath, buffer, {
      contentType,
      upsert: false,
    });

  if (uploadError) {
    return { success: false, error: uploadError.message };
  }

  const { data: urlData } = db.storage.from("event-content").getPublicUrl(filePath);
  const publicUrl = urlData.publicUrl;

  const { error: updateError } = await setPicture(db, conferenceId, surfaceId, publicUrl);
  if (updateError) {
    await db.storage.from("event-content").remove([filePath]);
    return { success: false, error: updateError };
  }

  return { success: true, url: publicUrl };
}

/** Clear one room's background picture. Only that picture's file goes with it. */
export async function removeFloorPlanImage(
  conferenceId: string,
  surfaceId: string | null = null
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();

  const { previousUrl, error } = await setPicture(db, conferenceId, surfaceId, null);
  if (error) return { success: false, error };

  const path = previousUrl?.split("/event-content/")[1];
  if (path?.startsWith(`floor-plans/${conferenceId}/`)) {
    await db.storage.from("event-content").remove([decodeURIComponent(path)]);
  }
  return { success: true };
}
