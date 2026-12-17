"use server";

import { revalidatePath } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { isGlobalAdmin, requireAuthenticated } from "@/lib/auth/guards";
import { firstFreeSlot, loadModeratorBoard, sameInstant } from "@/lib/conference/moderator-shifts";

/**
 * Taking and dropping a Big Ideas Day moderator shift.
 *
 * The board (profiles.global_role = 'admin', see lib/board/vote-roster.ts) and
 * staff can take one. Each acts only on the signed-in person's own place.
 */

type Result<T> = { success: true; data: T } | { success: false; error: string };

const PAGE = "/big-ideas-day/moderators";

async function boardMember() {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { ok: false as const, error: "Sign in to pick a shift." };
  if (!isGlobalAdmin(auth.ctx.globalRole)) {
    return { ok: false as const, error: "Moderator shifts are for CSC's board of directors." };
  }
  return { ok: true as const, userId: auth.ctx.userId };
}

export async function takeModeratorShift(params: {
  conferenceId: string;
  startsAt: string;
}): Promise<Result<null>> {
  const who = await boardMember();
  if (!who.ok) return { success: false, error: who.error };

  const db = createAdminClient();
  // Only a shift on the schedule can be taken. A hidden form is not a gate.
  const board = await loadModeratorBoard(db, params.conferenceId, who.userId);
  const shift = board?.shifts.find((s) => sameInstant(s.startsAt, params.startsAt));
  if (!shift) return { success: false, error: "That shift is no longer on the schedule. Reload and pick again." };
  if (shift.mine) return { success: true, data: null };

  const slot = firstFreeSlot(shift.moderators.map((m) => m.slot));
  if (slot === null) return { success: false, error: "Both places on that shift are taken." };

  const { error } = await db.from("conference_moderator_signups").insert({
    conference_id: params.conferenceId,
    starts_at: shift.startsAt,
    slot,
    profile_id: who.userId,
  });
  if (error) {
    // The unique keys are the referee when two people click at once.
    return {
      success: false,
      error: error.code === "23505" ? "Someone just took that place. Here is who has it now." : error.message,
    };
  }

  revalidatePath(PAGE);
  return { success: true, data: null };
}

export async function dropModeratorShift(params: {
  conferenceId: string;
  startsAt: string;
}): Promise<Result<null>> {
  const who = await boardMember();
  if (!who.ok) return { success: false, error: who.error };

  // Not checked against the schedule: a stranded sign-up must still be droppable.
  const { error } = await createAdminClient()
    .from("conference_moderator_signups")
    .delete()
    .eq("conference_id", params.conferenceId)
    .eq("starts_at", params.startsAt)
    .eq("profile_id", who.userId);
  if (error) return { success: false, error: error.message };

  revalidatePath(PAGE);
  return { success: true, data: null };
}
