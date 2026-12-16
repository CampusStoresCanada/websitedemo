/**
 * Seat rules → an event's calendar invitations.
 *
 * A `calendar_event` rule in `circle_space_rules` invites everyone holding a
 * qualifying conference pass to the event's Google Calendar entry. Google sends
 * each of them a real invitation, which Gmail, Outlook and Apple Mail put on the
 * calendar by themselves. Runs on the same hourly tick as the Circle spaces
 * (lib/circle/conference-access.ts), so a seat filled next week is invited
 * within the hour.
 *
 * ⛔ Each address is invited ONCE per rule, ever. Who has been invited is read
 * from the rule's own rows in `audit_log` (append-only), not from the entry's
 * guest list: somebody taken off the entry by hand stays off, instead of being
 * re-invited every hour.
 *
 * ⛔ Nobody is ever uninvited. Taking a guest off sends them a cancellation,
 * and a seat changing hands inside a company is not a reason to send one.
 *
 * Stops at the event's start: after that, a new seat holder needs the
 * recording, not an invitation.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { createCalendarEventWithMeet, inviteToCalendarEvent } from "@/lib/google/calendar";
import { loadHardBouncedEmails } from "@/lib/comms/suppressions";
import { logAuditEvent } from "@/lib/ops/audit";
import type { SeatHolding } from "@/lib/conference/seats";
import type { ConferencePassRule, RuleLastRun } from "@/lib/circle/space-rules";
import { parseUTC } from "@/lib/utils";

type Db = ReturnType<typeof createAdminClient>;

/** The audit action that records who a rule invited. Read back as the ledger. */
export const CALENDAR_INVITED_ACTION = "calendar_guests_invited";

const IN_CHUNK = 150; // PostgREST .in() fails past ~200 ids

/** An address CSC owns is staff or a forwarder, never an exhibitor to invite. */
const CSC_DOMAIN = "@campusstores.ca";
const PLACEHOLDER = /placeholder|example\./i;

export type CalendarResult = {
  label: string;
  eventId: string;
  holders: number;
  invited: number;
  guests: number;
  leftOut: number;
};

/**
 * The address an invitation goes to, or why there is none.
 *
 * Same order the conference emails use: the address given for this conference
 * first, then the person's work address, then their contact address. The
 * invitation should land in the inbox the invite email did.
 */
export function inviteAddress(p: {
  contactEmail: string | null;
  workEmail: string | null;
  email: string | null;
  orgIsTest: boolean;
}): { email: string } | { reason: string } {
  const email = (p.contactEmail || p.workEmail || p.email || "").trim().toLowerCase();
  if (!email) return { reason: "no address" };
  if (p.orgIsTest) return { reason: "test company" };
  if (email.endsWith(CSC_DOMAIN)) return { reason: "CSC address" };
  if (PLACEHOLDER.test(email)) return { reason: "placeholder address" };
  return { email };
}

async function chunked<T>(
  ids: string[],
  read: (slice: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await read(ids.slice(i, i + IN_CHUNK));
    // A partial list would read as "these people have no seat" and skip them.
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
  }
  return out;
}

/** Everyone a pass rule would invite, by address, and how many it cannot. */
export async function calendarInviteesFor(
  db: Db,
  seats: SeatHolding[]
): Promise<{ invitees: string[]; holders: number; leftOut: number }> {
  const personOrg = new Map<string, string>();
  for (const s of seats) if (s.holderPersonId) personOrg.set(s.holderPersonId, s.organizationId);
  const personIds = [...personOrg.keys()];

  const people = await chunked(personIds, (slice) =>
    db.from("conference_people").select("id, contact_email, contact_id").in("id", slice)
  );
  const contactIds = [...new Set(people.map((p) => p.contact_id).filter((x): x is string => !!x))];
  const contacts = new Map(
    (
      await chunked(contactIds, (slice) => db.from("contacts").select("id, email, work_email").in("id", slice))
    ).map((c) => [c.id, c])
  );
  const orgIds = [...new Set(personOrg.values())].filter(Boolean);
  const testOrgs = new Set(
    (await chunked(orgIds, (slice) => db.from("organizations").select("id, is_test").in("id", slice)))
      .filter((o) => o.is_test)
      .map((o) => o.id)
  );

  const chosen = new Set<string>();
  let leftOut = 0;
  for (const p of people) {
    const c = p.contact_id ? contacts.get(p.contact_id) : undefined;
    const pick = inviteAddress({
      contactEmail: p.contact_email,
      workEmail: c?.work_email ?? null,
      email: c?.email ?? null,
      orgIsTest: testOrgs.has(personOrg.get(p.id) ?? ""),
    });
    if ("email" in pick) chosen.add(pick.email);
    else leftOut++;
  }

  // Google would send these anyway, and the bounce would land in the
  // organiser's inbox. The same list the platform's own mail checks.
  const bounced = await loadHardBouncedEmails([...chosen]);
  const invitees = [...chosen].filter((e) => !bounced.has(e));
  leftOut += chosen.size - invitees.length;

  return { invitees, holders: people.length, leftOut };
}

/**
 * The event's calendar entry, made now if it has none. The entry carries the
 * event's own join link when it has one; an in-person event carries its venue.
 * Never mints a Meet: that belongs to publishing an online event with no link.
 */
export async function ensureCalendarEntry(
  db: Db,
  eventId: string
): Promise<
  { ok: true; googleEventId: string; title: string; startsAt: Date; created: boolean } | { ok: false; error: string }
> {
  const { data: ev, error } = await db
    .from("events")
    .select("id, title, status, starts_at, ends_at, is_virtual, virtual_link, location, google_event_id")
    .eq("id", eventId)
    .maybeSingle();
  if (error) return { ok: false, error: `could not load the event: ${error.message}` };
  if (!ev) return { ok: false, error: "the event no longer exists" };
  if (ev.status === "cancelled") return { ok: false, error: `${ev.title} is cancelled` };
  if (!ev.starts_at) return { ok: false, error: `${ev.title} has no start time` };

  const startsAt = parseUTC(ev.starts_at);
  if (ev.google_event_id)
    return { ok: true, googleEventId: ev.google_event_id, title: ev.title, startsAt, created: false };

  if (ev.is_virtual && !ev.virtual_link)
    return { ok: false, error: `${ev.title} is online but has no join link yet. Add it to the event first.` };

  const made = await createCalendarEventWithMeet({
    eventId: ev.id,
    title: ev.title,
    startsAt: startsAt.toISOString(),
    endsAt: ev.ends_at ? parseUTC(ev.ends_at).toISOString() : null,
    joinLink: ev.virtual_link,
    mintMeet: false,
    location: ev.location,
  });
  if (!made.ok) return { ok: false, error: `could not make the calendar entry: ${made.error}` };

  // Only onto an event that still has none: a second entry would mean two
  // invitations for one event.
  const { data: saved, error: saveErr } = await db
    .from("events")
    .update({ google_event_id: made.googleEventId })
    .eq("id", ev.id)
    .is("google_event_id", null)
    .select("id");
  if (saveErr || !saved?.length)
    return {
      ok: false,
      error: `made calendar entry ${made.googleEventId} but could not save it on the event: ${
        saveErr?.message ?? "the event already had one"
      }`,
    };

  return { ok: true, googleEventId: made.googleEventId, title: ev.title, startsAt, created: true };
}

/** Every address this rule has ever invited, from its own audit rows. */
async function everInvited(db: Db, ruleId: string): Promise<Set<string>> {
  const { data, error } = await db
    .from("audit_log")
    .select("details")
    .eq("action", CALENDAR_INVITED_ACTION)
    .eq("entity_type", "circle_space_rule")
    .eq("entity_id", ruleId);
  // Unread is not "nobody": guessing empty would re-invite everyone.
  if (error) throw new Error(`could not read who was already invited: ${error.message}`);
  const out = new Set<string>();
  for (const row of data ?? []) {
    const emails = (row.details as { emails?: unknown } | null)?.emails;
    if (Array.isArray(emails)) for (const e of emails) if (typeof e === "string") out.add(e.toLowerCase());
  }
  return out;
}

/**
 * Invite whoever qualifies and has not been invited by this rule before.
 * Reports rather than throws; the caller records `lastRun` on the rule.
 */
export async function syncCalendarGuests(
  db: Db,
  rule: Pick<ConferencePassRule, "id" | "label">,
  eventId: string,
  people: { invitees: string[]; holders: number; leftOut: number },
  now: Date = new Date()
): Promise<{ lastRun: RuleLastRun; result?: CalendarResult }> {
  // Checked before anything is made: an event that has started needs no entry.
  const { data: ev } = await db.from("events").select("title, starts_at").eq("id", eventId).maybeSingle();
  if (ev?.starts_at && parseUTC(ev.starts_at) <= now)
    return { lastRun: { error: `${ev.title} has started, so nobody new is invited.` } };

  const entry = await ensureCalendarEntry(db, eventId);
  if (!entry.ok) return { lastRun: { error: entry.error } };

  let already: Set<string>;
  try {
    already = await everInvited(db, rule.id);
  } catch (e) {
    return { lastRun: { error: e instanceof Error ? e.message : String(e) } };
  }

  const res = await inviteToCalendarEvent(
    entry.googleEventId,
    people.invitees.filter((e) => !already.has(e))
  );
  if (!res.ok) return { lastRun: { error: `could not invite: ${res.error}` } };

  const counts: RuleLastRun = {
    holders: people.holders,
    inSpace: res.guestCount,
    queuedAdds: res.invited.length,
    leftOut: people.leftOut,
  };

  if (res.invited.length > 0) {
    try {
      await logAuditEvent({
        action: CALENDAR_INVITED_ACTION,
        entityType: "circle_space_rule",
        entityId: rule.id,
        actorType: "cron",
        details: { eventId, googleEventId: entry.googleEventId, emails: res.invited },
      });
    } catch (e) {
      // The invitations went. Say so, and say the record of them did not.
      counts.error = `invited ${res.invited.length}, but could not record who: ${
        e instanceof Error ? e.message : String(e)
      }`;
    }
  }

  return {
    lastRun: counts,
    result: {
      label: rule.label,
      eventId,
      holders: people.holders,
      invited: res.invited.length,
      guests: res.guestCount,
      leftOut: people.leftOut,
    },
  };
}
