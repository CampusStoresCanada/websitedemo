import type { createAdminClient } from "@/lib/supabase/admin";
import { zonedWallTimeToUtcIso } from "@/lib/conference/tz";
import { clock, hhmm, loadBigIdeasDay, wallMinutesInZone } from "@/lib/conference/big-ideas-day";

/**
 * Big Ideas Day moderator shifts: when the board moderates, and who has which.
 *
 * Steve, 2026-12-17: directors pick their own shifts from a post in Board
 * Stuff, which frames /big-ideas-day/moderators?embed=1.
 *
 * ⛔ The shifts are NOT stored. They are the stretches between meals that
 * big-ideas-day.ts already derives for the presentations, so moving lunch
 * moves the shifts too. A sign-up is keyed by when its shift starts. One that
 * no longer matches a shift (lunch moved after someone signed up) is shown as
 * stranded, never dropped, so nobody loses a commitment without seeing it.
 */

type Db = ReturnType<typeof createAdminClient>;

/** Steve, 2026-12-17: two directors per shift. */
export const MODERATOR_SHIFT_CAPACITY = 2;

export type ShiftModerator = { profileId: string; name: string; slot: number };

export type ModeratorShift = {
  /** The shift's key: when it starts, as a UTC instant. */
  startsAt: string;
  /** "9:00 to 10:30", in the conference's own zone. */
  label: string;
  moderators: ShiftModerator[];
  /** The viewer holds one of its places. */
  mine: boolean;
  full: boolean;
};

export type ModeratorBoard = {
  dayLabel: string | null;
  shifts: ModeratorShift[];
  /** Sign-ups on a time that is no longer a shift. */
  stranded: Array<{ startsAt: string; profileId: string; name: string; label: string }>;
};

export type SignupRow = { starts_at: string; slot: number; profile_id: string };

/** The lowest place on a shift nobody holds, or null when it is full. */
export function firstFreeSlot(taken: number[], capacity = MODERATOR_SHIFT_CAPACITY): number | null {
  for (let slot = 1; slot <= capacity; slot++) if (!taken.includes(slot)) return slot;
  return null;
}

/** Same instant? Supabase hands back "+00:00" where we wrote "Z". */
export function sameInstant(a: string, b: string): boolean {
  return new Date(a).getTime() === new Date(b).getTime();
}

/** The shifts, with who holds them, for one viewer. Pure, so it can be tested. */
export function arrangeShifts(input: {
  windows: Array<{ start: number; end: number }>;
  dayIso: string;
  timeZone: string;
  rows: SignupRow[];
  names: Map<string, string>;
  viewerId: string | null;
  capacity?: number;
}): Pick<ModeratorBoard, "shifts" | "stranded"> {
  const capacity = input.capacity ?? MODERATOR_SHIFT_CAPACITY;
  const nameOf = (id: string) => input.names.get(id) ?? "A director";
  const placed = new Set<SignupRow>();

  const shifts = input.windows.map((w) => {
    const startsAt = zonedWallTimeToUtcIso(input.dayIso, hhmm(w.start), input.timeZone);
    const rows = input.rows.filter((r) => sameInstant(r.starts_at, startsAt));
    rows.forEach((r) => placed.add(r));
    const moderators = rows
      .map((r) => ({ profileId: r.profile_id, name: nameOf(r.profile_id), slot: r.slot }))
      .sort((a, z) => a.slot - z.slot);
    return {
      startsAt,
      label: `${clock(w.start)} to ${clock(w.end)}`,
      moderators,
      mine: input.viewerId !== null && moderators.some((m) => m.profileId === input.viewerId),
      full: moderators.length >= capacity,
    };
  });

  const stranded = input.rows
    .filter((r) => !placed.has(r))
    .map((r) => ({
      startsAt: r.starts_at,
      profileId: r.profile_id,
      name: nameOf(r.profile_id),
      label: clock(wallMinutesInZone(r.starts_at, input.timeZone)),
    }));

  return { shifts, stranded };
}

/** Everything the sign-up page needs, or null until Big Ideas Day has a day. */
export async function loadModeratorBoard(
  db: Db,
  conferenceId: string,
  viewerId: string | null
): Promise<ModeratorBoard | null> {
  const day = await loadBigIdeasDay(db, conferenceId);
  if (!day?.dayIso) return null;

  const { data: conference } = await db
    .from("conference_instances")
    .select("timezone")
    .eq("id", conferenceId)
    .maybeSingle();

  const { data: rows, error } = await db
    .from("conference_moderator_signups")
    .select("starts_at, slot, profile_id")
    .eq("conference_id", conferenceId);
  if (error) throw new Error(`[moderator-shifts] could not read sign-ups: ${error.message}`);

  const ids = [...new Set((rows ?? []).map((r) => r.profile_id))];
  const { data: profiles } = ids.length
    ? await db.from("profiles").select("id, display_name").in("id", ids)
    : { data: [] };
  const names = new Map(
    (profiles ?? []).map((p) => [p.id as string, (p.display_name as string | null) ?? "A director"])
  );

  return {
    dayLabel: day.dayLabel,
    ...arrangeShifts({
      windows: day.talkWindows,
      dayIso: day.dayIso,
      timeZone: conference?.timezone ?? "America/Toronto",
      rows: rows ?? [],
      names,
      viewerId,
    }),
  };
}
