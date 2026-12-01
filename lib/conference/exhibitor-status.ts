/**
 * Exhibitor status — "does this org hold a booth, and which one?"
 *
 * Deliberately independent of the conference-attendance resolution in
 * app/org/[slug]/page.tsx, which is gated behind a logged-in viewer. Booth
 * ownership is public information: the floor plan at
 * /conference/[year]/[edition]/floor-plan is public by design and already
 * shows which org sits in each booth, so gating the same fact on the org's
 * own profile would protect nothing.
 *
 * Safety comes from the status filter instead — only conferences in
 * VISIBLE_CONFERENCE_STATUSES are reported, so a draft conference's booth
 * sales never leak onto a public profile.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import { VISIBLE_CONFERENCE_STATUSES } from "@/lib/constants/conference";
import { getActiveConferenceInstance } from "@/lib/actions/conference-availability";
import { PLACEMENT_ROLE, resolvePlacements, resolveSurfaces, surfacesToShow } from "./floor-surfaces";
import { loadWaitingToOpen } from "./sales-open";

/** Public path to the conference mark used as the Exhibitor badge icon. */
export const EXHIBITOR_BADGE_LOGO = "/logos/conference-2027-mark.svg";

export type ExhibitorStatus = {
  conferenceId: string;
  conferenceName: string;
  year: number;
  editionCode: string;
  /**
   * Booth numbers held, ascending. A booth entity's `name` IS its number
   * ("402", "7") — the `number` attribute exists on the type but is null for
   * every booth in the catalogue, which is why the floor plan card already
   * falls back to `name`.
   */
  boothNumbers: string[];
  /** Public floor plan for the conference these booths belong to, opened on the first of them. */
  floorPlanHref: string;
};

type BalanceRow = {
  entity: { name: string; kind: string } | { name: string; kind: string }[] | null;
  conference:
    | { id: string; name: string; year: number; edition_code: string; start_date: string | null; status: string }
    | Array<{ id: string; name: string; year: number; edition_code: string; start_date: string | null; status: string }>
    | null;
};

const one = <T,>(v: T | T[] | null): T | null => (Array.isArray(v) ? (v[0] ?? null) : v);

/** Numeric where possible ("7" before "101"), lexical otherwise. */
function compareBoothNumbers(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Booths this org holds for its current conference — nearest upcoming, else
 * most recently past, matching how the org profile picks a "current"
 * conference elsewhere. Returns null when the org holds no booth in any
 * publicly visible conference.
 */
const BALANCE_SELECT =
  "organization_id, entity:conference_entities!entity_balances_entity_id_fkey(name, kind), conference:conference_instances!entity_balances_conference_id_fkey(id, name, year, edition_code, start_date, status)";

/**
 * Collapse one org's booth balance rows into a single ExhibitorStatus for its
 * "current" conference — nearest upcoming, else most recently past, matching
 * how the org profile picks a current conference elsewhere.
 */
function resolveCurrent(rows: BalanceRow[]): ExhibitorStatus | null {
  const byConference = new Map<string, { conference: ExhibitorStatus; start: number }>();

  for (const row of rows) {
    const entity = one(row.entity);
    const conference = one(row.conference);
    if (entity?.kind !== "booth" || !conference) continue;
    if (!VISIBLE_CONFERENCE_STATUSES.includes(conference.status as (typeof VISIBLE_CONFERENCE_STATUSES)[number])) {
      continue;
    }

    const existing = byConference.get(conference.id);
    if (existing) {
      existing.conference.boothNumbers.push(entity.name);
      continue;
    }
    const start = conference.start_date ? new Date(conference.start_date).getTime() : NaN;
    byConference.set(conference.id, {
      start: Number.isFinite(start) ? start : NaN,
      conference: {
        conferenceId: conference.id,
        conferenceName: conference.name,
        year: conference.year,
        editionCode: conference.edition_code,
        boothNumbers: [entity.name],
        floorPlanHref: `/conference/${conference.year}/${conference.edition_code}/floor-plan`,
      },
    });
  }

  if (byConference.size === 0) return null;

  const entries = [...byConference.values()];
  const now = Date.now();
  const dated = entries.filter((e) => Number.isFinite(e.start));
  const upcoming = dated.filter((e) => e.start >= now).sort((a, b) => a.start - b.start);
  const latestPast = dated.filter((e) => e.start < now).sort((a, b) => b.start - a.start);
  const chosen = upcoming[0] ?? latestPast[0] ?? entries[0];

  // De-dupe: an org can hold the same booth entity across more than one
  // balance row (e.g. a re-mint after a booth move), and the same number
  // should never render twice.
  chosen.conference.boothNumbers = [...new Set(chosen.conference.boothNumbers)].sort(
    compareBoothNumbers
  );
  // Opens on the booth: with more than one room, the plain floor plan opens on
  // whichever comes first, and the booth may not be in it.
  const [first] = chosen.conference.boothNumbers;
  if (first) chosen.conference.floorPlanHref += `?find=${encodeURIComponent(first)}`;
  return chosen.conference;
}

/**
 * Booths this org holds for its current conference. Returns null when the org
 * holds no booth in any publicly visible conference.
 */
export async function getExhibitorStatusForOrg(
  organizationId: string
): Promise<ExhibitorStatus | null> {
  const { data, error } = await createAdminClient()
    .from("entity_balances")
    .select(BALANCE_SELECT)
    .eq("organization_id", organizationId);

  if (error || !data) return null;
  return resolveCurrent(data as unknown as BalanceRow[]);
}

/**
 * Batch version for list views (the partners directory) — one query for every
 * org rather than one per row. Booth counts are small (tens), so this loads
 * the whole set and groups in memory.
 */
export async function getExhibitorStatusByOrg(): Promise<Map<string, ExhibitorStatus>> {
  const { data, error } = await createAdminClient()
    .from("entity_balances")
    .select(BALANCE_SELECT)
    .not("organization_id", "is", null);

  const out = new Map<string, ExhibitorStatus>();
  if (error || !data) return out;

  const rowsByOrg = new Map<string, BalanceRow[]>();
  for (const row of data as unknown as Array<BalanceRow & { organization_id: string | null }>) {
    if (!row.organization_id) continue;
    const bucket = rowsByOrg.get(row.organization_id);
    if (bucket) bucket.push(row);
    else rowsByOrg.set(row.organization_id, [row]);
  }

  for (const [orgId, rows] of rowsByOrg) {
    const status = resolveCurrent(rows);
    if (status) out.set(orgId, status);
  }
  return out;
}

/**
 * Which room each of these booths is in, by booth id. Empty for a conference
 * with one room: "Booth 402" says it all there, and naming the only room on
 * every cart line and receipt is noise.
 */
export async function loadBoothRooms(conferenceId: string, boothIds: string[]): Promise<Map<string, string>> {
  const rooms = new Map<string, string>();
  if (boothIds.length === 0) return rooms;
  const db = createAdminClient();
  const [{ data: entities }, { data: refs }, waiting] = await Promise.all([
    db.from("conference_entities").select("id, name, attributes").eq("conference_id", conferenceId).eq("kind", "floorplan"),
    db.from("conference_entity_refs").select("from_entity_id, to_entity_id, role")
      .eq("conference_id", conferenceId).eq("role", PLACEMENT_ROLE),
    loadWaitingToOpen(conferenceId),
  ]);
  const all = resolveSurfaces(entities ?? [], null);
  const placements = resolvePlacements(refs ?? [], all);
  // A room nobody can see yet is not a room to tell apart from this one.
  const showing = surfacesToShow(all, placements, waiting);
  if (showing.length < 2) return rooms;
  for (const id of boothIds) {
    const room = showing.find((s) => s.id === placements.get(id));
    if (room) rooms.set(id, room.name);
  }
  return rooms;
}

/**
 * Which orgs already hold a booth at the conference currently ON SALE.
 *
 * Deliberately not getExhibitorStatusByOrg() on its own. That reader answers
 * "what is this org's booth standing", and to keep a profile from reading as
 * blank in the gap between conferences it falls back to the most recently
 * PAST one. For a sales question that fallback is exactly backwards: a partner
 * who exhibited last year and has bought nothing for the upcoming show is the
 * most worthwhile call on the list, and the fallback would report them as an
 * exhibitor and hide them. So this narrows by conference id.
 *
 * Returns null when no conference is open for registration — "not yet in a
 * booth" is not a meaningful thing to say about anyone when there is no booth
 * to buy, and a caller should render nothing rather than tag the whole list.
 */
export async function getActiveConferenceBoothHolders(): Promise<{
  conferenceId: string;
  year: number;
  orgIds: string[];
} | null> {
  const active = await getActiveConferenceInstance();
  if (!active) return null;

  const statusByOrg = await getExhibitorStatusByOrg();
  const orgIds: string[] = [];
  for (const [orgId, status] of statusByOrg) {
    if (status.conferenceId === active.id) orgIds.push(orgId);
  }
  return { conferenceId: active.id, year: active.year, orgIds };
}
