import { ENTITY_SELECT, buildEntityGraph } from "@/lib/conference/entity-rows";
import { resolveAccess } from "@/lib/conference/entity-commerce";
import { grantTypesForKinds } from "@/lib/conference/entity-obligations";
import { offerRequiresOwnershipOfEntityIds } from "@/lib/conference/ownership-gate";
import { eligibleTiers } from "@/lib/conference/entity-pricing";
import type { BuildEntity } from "@/lib/actions/conference-entities";

/**
 * THE answer to "who has assigned seats, and what type of seats are they?"
 *
 * `entity_balance_seats` is the only place a seat↔person link exists — it is FK
 * enforced to `conference_people`, and `allocateSeat` is the only writer of
 * `holder_person_id`. So the STORE was never in doubt. What was missing was a
 * single READER: before this module, 19 query sites across 12 files each wrote
 * their own select, in eight different shapes, including two different spellings
 * of the same join to reach the entity's kind.
 *
 * ⛔ Do not query `entity_balance_seats` directly. An eslint rule enforces this
 * (same mechanism that keeps `getClaims` behind lib/auth/guards.ts); this file
 * is the single exemption. If this function cannot answer your question, widen
 * it here so every caller gets the fix — do not open a twentieth query.
 */

/** The column list every seat read selects — kept beside the row type, as ENTITY_SELECT is. */
export const SEAT_SELECT =
  "id, conference_id, organization_id, entity_id, balance_id, seat_index, holder_person_id, created_at";

export type SeatHolding = {
  seatId: string;
  conferenceId: string;
  organizationId: string;
  seatIndex: number | null;
  /**
   * The balance (one purchase line) the seat came from, which leads to the
   * purchase and the order that paid for it. Widened in for a registration's
   * included events, which are the seats minted by the SAME purchase
   * (included-seats.ts), and to refund the right order when a paid seat is
   * switched to the CANCOLL-funded registration.
   */
  balanceId: string | null;
  /** The catalogue thing this seat is for. */
  entityId: string;
  entityKind: string;
  entityName: string;
  /** Who is named to it. Null means the seat is sold but unassigned. */
  holderPersonId: string | null;
  /**
   * The holder's display name and login, resolved from conference_people.
   *
   * Widened in when the meeting system came off conference_registrations: three
   * separate places were each re-joining seat → person to put a name on a
   * meeting, which is how you get nineteen query shapes. Null when the seat is
   * unassigned, or when the person row is missing.
   */
  holderName: string | null;
  holderUserId: string | null;
  /**
   * The holder's `contacts` id — the join key the match engine reads
   * (`match_edges.subject_contact_id`).
   *
   * ⛔ `contact_id` FIRST, then `canonical_person_id`. Both columns on
   * conference_people point at `contacts`, but only `contact_id` has a foreign
   * key; `canonical_person_id` has none, and on CSC 2027 one row already points
   * at a contact that does not exist. The badge pipeline found that the hard
   * way — reading the unenforced column resolved no identity for a real person
   * and silently fell back to splitting their display name.
   *
   * Widened in here rather than resolved a third time: badges/run.ts and
   * person-agenda.ts each already do this join, and a scheduler doing its own
   * would be the third copy of a rule that is only correct one way.
   */
  holderContactId: string | null;
  /** When the seat was allocated — the nearest thing to a registration date,
   *  and a sort key some organisers want their print file stacked by. */
  seatedAt: string | null;
};

export type SeatQuery = {
  conferenceId: string;
  /** Only this org's seats. */
  organizationId?: string;
  /** Only seats held by this person. */
  holderPersonId?: string;
  /** Only these catalogue kinds, e.g. ["registration"]. */
  entityKinds?: string[];
  /** Only seats nobody is named to, or only seats somebody is. */
  assigned?: boolean;
  /**
   * Only seats from these balances — what one order's purchases gave. Widened
   * in for the check-in desk, which follows a sale it started to the people it
   * seated.
   */
  balanceIds?: string[];
  /** Only these seats. */
  seatIds?: string[];
};

export type UsageIntentRow = {
  intended_quantity: number;
  declared_against_total: number;
};

/**
 * How many of one entity's seats the org has told us it will fill, or null
 * when it has not said (or what it said no longer applies).
 *
 * THE rule for "bought 4, sending 1" — the checklist, the org page's staffing
 * banner, the headcount and the badge run all read it here. Before this it was
 * written out twice and ignored in three places, so Rains declared "using 1 of
 * 4" and the org page kept asking them to name three more people.
 *
 * A later purchase can raise the real count past what they saw when they
 * declared — said "using 1 of 4", then bought 2 more, now holding 6. The old
 * "1" was not a decision about the extra seats, so it is stale: null, and the
 * caller falls back to every seat until they re-declare. Capped at the real
 * count so a refund can never make the number impossible to meet.
 */
export function declaredSeatsToFill(
  totalSeats: number,
  intent: UsageIntentRow | null | undefined
): number | null {
  if (!intent || totalSeats > intent.declared_against_total) return null;
  return Math.min(intent.intended_quantity, totalSeats);
}

// The shape of the client this needs. Kept structural rather than importing a
// Supabase type so callers can pass an admin client or a scoped one.
type SeatDb = {
  from: (table: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    select: (columns: string) => any;
  };
};

/** The API returns at most this many rows for one read, and says nothing when it cuts a list short. */
const API_ROW_CAP = 1000;
const HOLDER_LOOKUP_CHUNK = 150;

/**
 * Every row a query matches, not just the first thousand.
 *
 * One read is enough for a short list. A list that comes back exactly at the
 * cap may have been cut, so it is read again in ordered pages until a short
 * page says the end was reached. Without this a conference past 1,000 seats
 * (or 1,000 catalogue links; 2027 had 619 in November) would lose the rest
 * with no error: seats missing from badges, rosters and the Circle job.
 */
async function readEveryRow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  build: () => any,
  failure: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any[]> {
  const first = await build();
  if (first.error) throw new Error(`${failure}: ${first.error.message}`);
  const firstRows = first.data ?? [];
  if (firstRows.length < API_ROW_CAP) return firstRows;

  const all = [];
  for (let from = 0; ; from += API_ROW_CAP) {
    const page = await build().order("id").range(from, from + API_ROW_CAP - 1);
    if (page.error) throw new Error(`${failure}: ${page.error.message}`);
    const rows = page.data ?? [];
    all.push(...rows);
    if (rows.length < API_ROW_CAP) return all;
  }
}

/**
 * Load seat holdings, resolved against the catalogue.
 *
 * Returns one row per seat — assigned or not — with its entity kind and name
 * already joined, because "what type of seat is it" is half the question and
 * every caller was answering it separately. The catalogue graph comes back too:
 * it had to be built to answer the question, and callers that go on to walk it
 * (access, obligations, what a type includes) would otherwise re-query for
 * something already in hand.
 *
 * Throws on a read failure. A seat list that cannot load is not an empty one,
 * and an empty one means "nobody is coming", which is a very expensive thing to
 * report by accident.
 */
export async function loadSeatHoldings(
  db: SeatDb,
  query: SeatQuery
): Promise<{ seats: SeatHolding[]; entitiesById: Map<string, BuildEntity> }> {
  // Built fresh each time it is read, because a query can only be awaited once
  // and a long result is read again in pages (readEveryRow).
  const seatQuery = () => {
    let q = db.from("entity_balance_seats").select(SEAT_SELECT).eq("conference_id", query.conferenceId);
    if (query.organizationId) q = q.eq("organization_id", query.organizationId);
    if (query.holderPersonId) q = q.eq("holder_person_id", query.holderPersonId);
    if (query.assigned === true) q = q.not("holder_person_id", "is", null);
    if (query.assigned === false) q = q.is("holder_person_id", null);
    if (query.balanceIds) q = q.in("balance_id", query.balanceIds);
    if (query.seatIds) q = q.in("id", query.seatIds);
    return q;
  };

  const [seatRows, entityRows, refRows] = await Promise.all([
    readEveryRow(seatQuery, "Could not load conference seats"),
    readEveryRow(
      () => db.from("conference_entities").select(ENTITY_SELECT).eq("conference_id", query.conferenceId),
      "Could not load the conference catalog"
    ),
    readEveryRow(
      () =>
        db
          .from("conference_entity_refs")
          .select("id, from_entity_id, to_entity_id, role, quantity")
          .eq("conference_id", query.conferenceId),
      "Could not load the conference catalog"
    ),
  ]);
  const seatRes = { data: seatRows };
  const entityRes = { data: entityRows };
  const refRes = { data: refRows };

  const byId = new Map<string, BuildEntity>(
    buildEntityGraph(entityRes.data ?? [], refRes.data ?? []).map((e) => [e.id, e])
  );

  const kinds = query.entityKinds ? new Set(query.entityKinds) : null;
  const out: SeatHolding[] = [];
  const orphaned: string[] = [];
  for (const row of (seatRes.data ?? []) as Array<Record<string, unknown>>) {
    const entityId = typeof row.entity_id === "string" ? row.entity_id : null;
    const seatId = typeof row.id === "string" ? row.id : null;
    if (!entityId || !seatId) continue;
    const entity = byId.get(entityId);
    // A seat pointing at an entity this conference does not have is a PAID seat
    // we cannot describe. Silently dropping it removes somebody's registration
    // from the run with no trace — the same failure mode as reporting an
    // unreadable roster as an empty one, which this module exists to prevent.
    if (!entity) {
      orphaned.push(seatId);
      continue;
    }
    if (kinds && !kinds.has(entity.kind)) continue;
    out.push({
      seatId,
      conferenceId: query.conferenceId,
      organizationId: typeof row.organization_id === "string" ? row.organization_id : "",
      seatIndex: typeof row.seat_index === "number" ? row.seat_index : null,
      balanceId: typeof row.balance_id === "string" ? row.balance_id : null,
      entityId,
      entityKind: entity.kind,
      entityName: entity.name,
      holderPersonId: typeof row.holder_person_id === "string" ? row.holder_person_id : null,
      holderName: null,
      holderUserId: null,
      holderContactId: null,
      seatedAt: typeof row.created_at === "string" ? row.created_at : null,
    });
  }
  if (orphaned.length > 0) {
    throw new Error(
      `${orphaned.length} seat(s) reference an entity that is not in this conference's catalogue ` +
        `(first: ${orphaned[0]}). These are paid seats and must not be dropped silently.`
    );
  }
  /**
   * Resolve holder names in one pass. Callers that put a person's name against a
   * meeting, a badge or a roster all needed this join; doing it here is the
   * difference between one query shape and the nineteen this module replaced.
   */
  const holderIds = [...new Set(out.map((r) => r.holderPersonId).filter((id): id is string => !!id))];
  if (holderIds.length > 0) {
    // In chunks: the ids travel in the request address, and a few hundred of
    // them make it too long ("Bad Request"). With every holder in one request
    // this threw for the whole conference once enough seats were named.
    const people: Array<Record<string, unknown>> = [];
    for (let i = 0; i < holderIds.length; i += HOLDER_LOOKUP_CHUNK) {
      const peopleRes = await db
        .from("conference_people")
        .select("id, display_name, user_id, contact_id, canonical_person_id")
        .in("id", holderIds.slice(i, i + HOLDER_LOOKUP_CHUNK));
      if (peopleRes.error) {
        throw new Error(`Could not load seat holders: ${peopleRes.error.message}`);
      }
      people.push(...((peopleRes.data ?? []) as Array<Record<string, unknown>>));
    }
    const byPersonId = new Map(
      people.map((r) => [
        r.id as string,
        {
          name: typeof r.display_name === "string" ? r.display_name : null,
          userId: typeof r.user_id === "string" ? r.user_id : null,
          // FK-enforced column first — see holderContactId.
          contactId:
            (typeof r.contact_id === "string" && r.contact_id) ||
            (typeof r.canonical_person_id === "string" && r.canonical_person_id) ||
            null,
        },
      ])
    );
    for (const seat of out) {
      if (!seat.holderPersonId) continue;
      const person = byPersonId.get(seat.holderPersonId);
      if (!person) continue;
      seat.holderName = person.name;
      seat.holderUserId = person.userId;
      seat.holderContactId = person.contactId;
    }
  }

  return { seats: out, entitiesById: byId };
}

/**
 * Every "using N of M" declaration for a conference, keyed `${orgId}|${entityId}`
 * — the shape dropDeclinedSeats takes. Throws on a read failure: an unreadable
 * declaration list silently becoming "nobody declared" would put the declined
 * seats back on the headcount.
 */
export async function loadUsageIntents(
  db: SeatDb,
  conferenceId: string,
  organizationId?: string
): Promise<Map<string, UsageIntentRow>> {
  let intentQuery = db
    .from("conference_entity_usage_intents")
    .select("organization_id, entity_id, intended_quantity, declared_against_total")
    .eq("conference_id", conferenceId);
  if (organizationId) intentQuery = intentQuery.eq("organization_id", organizationId);
  const res = await intentQuery;
  if (res.error) throw new Error(`Could not load seat usage declarations: ${res.error.message}`);
  return new Map(
    ((res.data ?? []) as Array<UsageIntentRow & { organization_id: string; entity_id: string }>).map(
      (r) => [`${r.organization_id}|${r.entity_id}`, r]
    )
  );
}

/**
 * The unnamed seats an org has declined, per (org, entity). Named seats are
 * never declined — a person on a seat is coming whatever the number says. The
 * lowest-numbered empty seats are the ones kept, so the result is stable.
 *
 * ⛔ Declined is not deleted. The seat is still paid for, and the check-in
 * desk must still be able to name a walk-up to it. Use this for what counts
 * PEOPLE (a headcount, a blank badge, a chase list), never for what assigns
 * seats. Pass every seat of an entity: a pre-filtered list miscounts.
 */
export function declinedSeatIds(
  seats: Array<Pick<SeatHolding, "seatId" | "organizationId" | "entityId" | "seatIndex" | "holderPersonId">>,
  intents: Map<string, UsageIntentRow>
): Set<string> {
  const groups = new Map<string, typeof seats>();
  for (const seat of seats) {
    const key = `${seat.organizationId}|${seat.entityId}`;
    const list = groups.get(key) ?? [];
    list.push(seat);
    groups.set(key, list);
  }
  const declined = new Set<string>();
  for (const [key, group] of groups) {
    const toFill = declaredSeatsToFill(group.length, intents.get(key));
    if (toFill === null) continue;
    const named = group.filter((s) => s.holderPersonId).length;
    const keepEmpty = Math.max(0, toFill - named);
    group
      .filter((s) => !s.holderPersonId)
      .sort((a, b) => (a.seatIndex ?? 0) - (b.seatIndex ?? 0))
      .slice(keepEmpty)
      .forEach((s) => declined.add(s.seatId));
  }
  return declined;
}

/** `seats` without the declined ones — see declinedSeatIds. */
export function dropDeclinedSeats(seats: SeatHolding[], intents: Map<string, UsageIntentRow>): SeatHolding[] {
  const declined = declinedSeatIds(seats, intents);
  return seats.filter((s) => !declined.has(s.seatId));
}

/**
 * Name somebody to a seat, or empty it, with the guard that keeps two writers
 * from bumping each other: `onlyIfEmpty` fills a seat nobody holds,
 * `onlyIfHeldBy` empties a seat only if that person still holds it. Returns
 * whether the seat changed.
 *
 * Kept beside the reader so a seat is touched in one file. allocateSeat and the
 * purchase mint predate this and still write their own (grandfathered in the
 * eslint list); new code comes here.
 */
export async function setSeatHolder(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- admin client
  db: any,
  seatId: string,
  personId: string | null,
  guard: { onlyIfEmpty?: boolean; onlyIfHeldBy?: string } = {}
): Promise<{ changed: boolean; error: string | null }> {
  let write = db.from("entity_balance_seats").update({ holder_person_id: personId }).eq("id", seatId);
  if (guard.onlyIfEmpty) write = write.is("holder_person_id", null);
  if (guard.onlyIfHeldBy) write = write.eq("holder_person_id", guard.onlyIfHeldBy);
  const { data, error } = await write.select("id");
  if (error) return { changed: false, error: error.message };
  return { changed: Array.isArray(data) && data.length > 0, error: null };
}

/**
 * Create one seat on a balance. The SQL mint (mint_v3_for_order) creates paid
 * seats; this is for the comp paths that have no order (the board's).
 */
export async function insertSeat(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- admin client
  db: any,
  seat: {
    conferenceId: string;
    organizationId: string | null;
    balanceId: string;
    entityId: string;
    seatIndex: number;
    holderPersonId: string | null;
  }
): Promise<{ error: string | null }> {
  const { error } = await db.from("entity_balance_seats").insert({
    conference_id: seat.conferenceId,
    organization_id: seat.organizationId,
    balance_id: seat.balanceId,
    entity_id: seat.entityId,
    seat_index: seat.seatIndex,
    holder_person_id: seat.holderPersonId,
  });
  return { error: error?.message ?? null };
}

/** The catalogue graph, for callers that also need to walk it (access, obligations). */
export { buildEntityGraph, ENTITY_SELECT };

/**
 * Does holding this registration put somebody in the curated meetings?
 *
 * Yes when its access closure reaches an entity of kind `meeting`, which is
 * what `meeting_access` means (ENTITY_KIND_TO_GRANT_TYPES). Today: Full
 * Conference, Board, Tuesday Day Pass and Connected Exhibitor Staff. No
 * Wednesday or Thursday pass, member or not.
 *
 * ⛔ ONE implementation, for the scheduler's candidate list, the seat a
 * person's meetings hang off, and who is asked to pick who they want to meet.
 * If those three disagree, somebody is asked for choices the scheduler will
 * never read, or scheduled without having been asked.
 */
export function takesMeetings(entityId: string, entitiesById: Map<string, BuildEntity>): boolean {
  const reachableKinds = [...resolveAccess([entityId], entitiesById)]
    .map((id) => entitiesById.get(id)?.kind)
    .filter((kind): kind is string => Boolean(kind));
  return grantTypesForKinds(reachableKinds).includes("meeting_access");
}

/**
 * Which side of the meeting table a registration type sits on. An exhibiting
 * type `requires_ownership_of` a booth: the Connected Exhibitor Staff
 * Registration does, a Full Conference or Board Registration does not. A
 * property of the TYPE, the same structural test the badge pipeline uses.
 *
 * ⛔ ONE implementation. The scheduler's candidate list and the agenda's
 * meeting role each kept their own copy of this until 2026-12-02; the
 * meeting-picks ask needs the same answer, so all three read this.
 */
export function isExhibitingRegistration(entityId: string, entitiesById: Map<string, BuildEntity>): boolean {
  const entity = entitiesById.get(entityId);
  if (!entity || entity.kind !== "registration") return false;
  return offerRequiresOwnershipOfEntityIds(entity.refs).some((id) => entitiesById.get(id)?.kind === "booth");
}

/**
 * A registration type for staff: its `who` names the Staff audience and nothing
 * else. Staff Registration is; Full Conference and Board are for Members.
 *
 * ⛔ Read off the TYPE, never the holder's organization. Organization type
 * "Staff" is only CSC's own; CANCOLL's staff member holds a Staff Registration
 * from an organization typed Vendor Partner, and the org-type test filed her
 * under Delegates on the Registrations page (Steve, 2026-12-02). The badge
 * she prints is chosen by the type, so this is the test that agrees with it.
 */
export function isStaffRegistration(entityId: string, entitiesById: Map<string, BuildEntity>): boolean {
  const entity = entitiesById.get(entityId);
  if (!entity || entity.kind !== "registration") return false;
  const tiers = eligibleTiers(entity, entitiesById);
  return tiers.length > 0 && tiers.every((tier) => tier === "staff");
}

/**
 * Does whoever holds this seat say for THEMSELVES who they want to meet?
 *
 * A registration in the meetings, on the delegate side: Full Conference,
 * CANCOLL-funded, Board. Not an exhibitor's staff, whose company picks once
 * for the suite (Steve, 2026-12-02: "Their organization picks who they want to
 * meet with"). Not CSC staff, whose registration is in no meeting at all.
 *
 * The /me picker and the checklist task ask exactly these people, so nobody
 * is shown a picker they are not being asked to use, or the reverse.
 */
export function picksOwnMeetings(entityId: string, entitiesById: Map<string, BuildEntity>): boolean {
  return (
    entitiesById.get(entityId)?.kind === "registration" &&
    takesMeetings(entityId, entitiesById) &&
    !isExhibitingRegistration(entityId, entitiesById)
  );
}

/**
 * Which of a person's seats do their MEETINGS hang off?
 *
 * Not simply their first registration. A person can hold more than one: a CSC
 * staffer with a Staff Registration who is also named to a Full Conference
 * Registration, a delegate who also holds a day pass. Picking the first one
 * returned put a real account on a Staff Registration — a type that is
 * `involved_in` no Meeting Block at all — so the schedule was queried for a
 * seat that cannot have meetings, correctly returned none, and the agenda
 * showed an attendee with a full programme and no meetings. No error anywhere.
 *
 * The graph already knows: the meeting seat is the registration whose access
 * closure reaches an entity of kind `meeting`. Here rather than in each caller,
 * because "which seat is this person's meeting seat" has one answer.
 */
export function pickMeetingSeat(
  seats: SeatHolding[],
  entitiesById: Map<string, BuildEntity>
): SeatHolding | null {
  const registrations = seats.filter((s) => s.entityKind === "registration");
  const inMeetings = registrations.find((s) => takesMeetings(s.entityId, entitiesById));
  // None of their registrations is in the meetings — exhibitor staff on a
  // booth-only type, or CSC staff. Fall back so nothing else shifts.
  return inMeetings ?? registrations[0] ?? null;
}
