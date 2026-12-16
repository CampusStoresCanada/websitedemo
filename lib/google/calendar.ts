// ─────────────────────────────────────────────────────────────────
// Google Calendar — service account helper
// Makes an event's calendar entry (minting a Meet, or carrying the event's own
// link), adds registrants and invitees as guests, moves the entry when the
// event moves, and deletes it when the event is cancelled.
// Signs in with the site's one Google login (see lib/google/directory.ts),
// whose delegation grant must include CALENDAR_SCOPE. Entries come from
// GOOGLE_CALENDAR_IMPERSONATE when set, otherwise from the Groups admin, and
// sit on that person's own calendar unless GOOGLE_CALENDAR_ID names another.
// Non-fatal: all errors are returned as { ok: false } never thrown.
// ─────────────────────────────────────────────────────────────────

import { google, type calendar_v3 } from "googleapis";
import { workspaceAuth, workspaceConfigured } from "@/lib/google/directory";

const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";
const CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID || "primary";

/**
 * The address the site's calendar entries come from. Google sends no
 * invitation to an entry's own organizer, so this address can never be shown
 * one.
 */
export function calendarOrganizer(): string {
  return (process.env.GOOGLE_CALENDAR_IMPERSONATE || process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL || "").toLowerCase();
}

function getCalendarClient() {
  if (!workspaceConfigured()) return null;
  // Acting as a person is what lets an entry carry guests and a Meet: a
  // service account on its own can do neither.
  const auth = workspaceAuth(CALENDAR_SCOPE, calendarOrganizer());
  return google.calendar({ version: "v3", auth });
}

/**
 * Read an entry, or null when it is not one this site made (see
 * CSC_EVENT_KEY). Every change to an existing entry goes through here, so a
 * calendar entry the site did not make (the board's meetings are Greg's) is
 * never edited, re-guested or deleted from the site, whoever the entries come
 * from.
 */
async function readOwnEntry(
  calendar: calendar_v3.Calendar,
  googleEventId: string,
  cscEventId?: string
): Promise<calendar_v3.Schema$Event | null> {
  const existing = await calendar.events.get({ calendarId: CALENDAR_ID, eventId: googleEventId });
  const mark = existing.data.extendedProperties?.private?.[CSC_EVENT_KEY];
  if (!mark || (cscEventId && mark !== cscEventId)) return null;
  return existing.data;
}

const NOT_OURS = "not a calendar entry this site made";

export interface CreateCalendarEventOptions {
  /** Used as the idempotency key — same eventId = same Google Calendar event */
  eventId: string;
  title: string;
  startsAt: string;  // ISO string
  endsAt?: string | null;
  /** Emails to add as attendees (pre-accepted). Creator should be included here. */
  attendeeEmails?: string[];
  /**
   * The event's own join link, when it already has one. The entry carries it
   * instead of a freshly minted Meet: a link somebody has already handed out
   * is the room people will go to, and a second room is an empty one.
   */
  joinLink?: string | null;
  /**
   * False for an in-person event: no Meet is minted and the entry carries the
   * venue instead. Ignored when `joinLink` is given.
   */
  mintMeet?: boolean;
  location?: string | null;
}

/**
 * Marks an entry as one this site made, keyed to the site event. Anything
 * without it (the board meetings, hand-imported from Greg's calendar) is never
 * edited from here.
 */
const CSC_EVENT_KEY = "cscEventId";

/**
 * ⛔ Every entry this site makes hides its guest list. Guests are invited
 * one by one, often from competing companies, and Google's default would show
 * each of them everyone else's address.
 */
const PRIVATE_GUEST_LIST = { guestsCanSeeOtherGuests: false, guestsCanInviteOthers: false } as const;

export type CreateCalendarEventResult =
  | { ok: true; meetLink: string; googleEventId: string }
  | { ok: false; error: string };

/**
 * Create a Google Calendar event with a Meet link for a virtual CSC event.
 * Idempotent: uses eventId as the requestId so repeat calls return the same link.
 */
export async function createCalendarEventWithMeet(
  options: CreateCalendarEventOptions
): Promise<CreateCalendarEventResult> {
  const calendar = getCalendarClient();

  if (!calendar) {
    return { ok: false, error: "Google Calendar not configured (missing env vars)" };
  }

  // Default end time: 1 hour after start if not provided
  const startDt = new Date(options.startsAt);
  const endDt = options.endsAt
    ? new Date(options.endsAt)
    : new Date(startDt.getTime() + 60 * 60 * 1000);

  const join: calendar_v3.Schema$Event = options.joinLink
    ? { location: options.joinLink, description: `Join: ${options.joinLink}` }
    : options.mintMeet === false
      ? { location: options.location ?? undefined }
      : {
          conferenceData: {
            createRequest: {
              // Stable requestId = same Meet link on retry
              requestId: `csc-event-${options.eventId}`,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          },
        };

  try {
    const response = await calendar.events.insert({
      calendarId: CALENDAR_ID,
      conferenceDataVersion: join.conferenceData ? 1 : 0,
      requestBody: {
        summary: options.title,
        start: { dateTime: startDt.toISOString() },
        end: { dateTime: endDt.toISOString() },
        attendees: options.attendeeEmails?.map((email) => ({
          email,
          responseStatus: "accepted",
        })),
        ...PRIVATE_GUEST_LIST,
        extendedProperties: { private: { [CSC_EVENT_KEY]: options.eventId } },
        ...join,
      },
    });

    const event = response.data;
    const meetLink =
      options.joinLink ??
      event.conferenceData?.entryPoints?.find((ep) => ep.entryPointType === "video")?.uri ??
      (options.mintMeet === false ? "" : undefined);

    if (meetLink === undefined) {
      return { ok: false, error: "Google Calendar event created but no Meet link returned" };
    }

    return {
      ok: true,
      meetLink,
      googleEventId: event.id ?? "",
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Add an attendee to an existing Google Calendar event.
 * Google will automatically send them a calendar invite email.
 * Uses patch with sendUpdates="externalOnly" so only the new attendee gets notified.
 * Idempotent — if the email is already an attendee the existing entry is preserved.
 */
export async function addAttendeeToCalendarEvent(
  googleEventId: string,
  email: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const calendar = getCalendarClient();
  if (!calendar) return { ok: false, error: "Google Calendar not configured" };

  try {
    // Fetch current attendees so we can merge (patch replaces the whole attendees array)
    const existing = await readOwnEntry(calendar, googleEventId);
    if (!existing) return { ok: false, error: NOT_OURS };

    const currentAttendees = existing.attendees ?? [];
    const alreadyAdded = currentAttendees.some(
      (a) => a.email?.toLowerCase() === email.toLowerCase()
    );

    if (alreadyAdded) return { ok: true };

    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId: googleEventId,
      sendUpdates: "externalOnly",
      requestBody: {
        attendees: [
          ...currentAttendees,
          { email, responseStatus: "accepted" },
        ],
      },
    });

    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export type InviteResult =
  | { ok: true; invited: string[]; alreadyGuests: string[]; guestCount: number }
  | { ok: false; error: string };

/**
 * Invite people to an entry: they are added as guests who have NOT answered,
 * and Google sends each new one a real invitation, the kind Gmail, Outlook and
 * Apple Mail put on the calendar by themselves.
 *
 * Different from addAttendeeToCalendarEvent on purpose. That one is for
 * somebody who registered, so they are written in as accepted and only
 * non-Google guests get an email. An invitation has not been answered yet, and
 * everyone gets the email, because a Google user whose calendar only takes
 * invitations from people they know would otherwise get nothing at all.
 *
 * One read and one write for any number of people. An address already on the
 * entry, in any state (declined included), is left exactly as it is.
 */
export async function inviteToCalendarEvent(
  googleEventId: string,
  emails: string[]
): Promise<InviteResult> {
  const calendar = getCalendarClient();
  if (!calendar) return { ok: false, error: "Google Calendar not configured" };

  try {
    const existing = await readOwnEntry(calendar, googleEventId);
    if (!existing) return { ok: false, error: NOT_OURS };
    const current = existing.attendees ?? [];
    const onEntry = new Set(current.map((a) => (a.email ?? "").toLowerCase()));

    const invited: string[] = [];
    const alreadyGuests: string[] = [];
    for (const raw of emails) {
      const email = raw.trim().toLowerCase();
      if (!email) continue;
      if (onEntry.has(email)) {
        if (!alreadyGuests.includes(email)) alreadyGuests.push(email);
      } else if (!invited.includes(email)) {
        invited.push(email);
      }
    }
    if (invited.length === 0) return { ok: true, invited, alreadyGuests, guestCount: current.length };

    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId: googleEventId,
      sendUpdates: "all",
      requestBody: {
        // The whole list: a patch replaces the attendees array outright.
        attendees: [...current, ...invited.map((email) => ({ email, responseStatus: "needsAction" }))],
        // Re-asserted on every write, so an entry made before this existed
        // stops showing its guests to each other the first time it is used.
        ...PRIVATE_GUEST_LIST,
      },
    });

    return { ok: true, invited, alreadyGuests, guestCount: current.length + invited.length };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Bring an entry this site made in line with its event after an edit, and tell
 * every guest. Without this, moving an event on the site would leave everyone
 * who was invited holding the old time.
 *
 * Refuses an entry the site did not make (see CSC_EVENT_KEY): the board's
 * meetings are Greg's calendar entries, and the site has no business moving them.
 */
export async function updateCalendarEntry(
  googleEventId: string,
  cscEventId: string,
  details: { title: string; startsAt: string; endsAt?: string | null; joinLink?: string | null }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const calendar = getCalendarClient();
  if (!calendar) return { ok: false, error: "Google Calendar not configured" };

  try {
    const existing = await readOwnEntry(calendar, googleEventId, cscEventId);
    if (!existing) return { ok: false, error: NOT_OURS };

    const startDt = new Date(details.startsAt);
    const endDt = details.endsAt ? new Date(details.endsAt) : new Date(startDt.getTime() + 60 * 60 * 1000);
    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId: googleEventId,
      sendUpdates: "all",
      requestBody: {
        summary: details.title,
        start: { dateTime: startDt.toISOString() },
        end: { dateTime: endDt.toISOString() },
        // Only an entry that carries the event's own link (no Meet of its own)
        // follows a change of link; a minted Meet IS the event's link.
        ...(details.joinLink && !existing.conferenceData
          ? { location: details.joinLink, description: `Join: ${details.joinLink}` }
          : {}),
      },
    });
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Remove an attendee from a Google Calendar event.
 * Google will send them a cancellation notice.
 */
export async function removeAttendeeFromCalendarEvent(
  googleEventId: string,
  email: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const calendar = getCalendarClient();
  if (!calendar) return { ok: false, error: "Google Calendar not configured" };

  try {
    const existing = await readOwnEntry(calendar, googleEventId);
    if (!existing) return { ok: false, error: NOT_OURS };

    const filtered = (existing.attendees ?? []).filter(
      (a) => a.email?.toLowerCase() !== email.toLowerCase()
    );

    await calendar.events.patch({
      calendarId: CALENDAR_ID,
      eventId: googleEventId,
      sendUpdates: "externalOnly",
      requestBody: { attendees: filtered },
    });

    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Delete a Google Calendar event by its Google event ID.
 * Used when an event is cancelled. Every guest is told: without it the entry
 * disappears from the organiser's calendar and stays on everybody else's.
 */
export async function deleteCalendarEvent(
  googleEventId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const calendar = getCalendarClient();
  if (!calendar) return { ok: false, error: "Google Calendar not configured" };

  try {
    if (!(await readOwnEntry(calendar, googleEventId))) return { ok: false, error: NOT_OURS };
    await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: googleEventId, sendUpdates: "all" });
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}
