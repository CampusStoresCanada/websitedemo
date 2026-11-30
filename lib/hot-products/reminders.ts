/**
 * When each email goes to a member who RSVP'd, and which one is due now.
 *
 * Pure, so the whole calendar can be tested without sending anything.
 *
 *   calendar   within the hour of RSVPing: the calendar file, and add your product
 *   add        ten days before places close, if the school has nothing finished
 *   last_call  two days before places close, same
 *   tomorrow   the day before, to everyone: the link, and where they stand
 */

import { deadlineDay } from "@/lib/benchmarking/deadline";

export const MAIL_KINDS = ["calendar", "add", "last_call", "tomorrow"] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

const ZONE = "America/Toronto";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Nobody gets two of these on the same day. */
const GAP = 20 * HOUR;
/** Someone who has only just RSVP'd has just been asked. */
const ADD_GAP = 3 * DAY;

/** 9 in the morning, Eastern, on a "2027-01-05" day. */
function easternMorning(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 14));
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" }).format(guess)
  );
  return new Date(guess.getTime() - (hour - 9) * HOUR);
}

function shiftDay(day: string, by: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + by)).toISOString().slice(0, 10);
}

export function mailSchedule(showcase: { startsAt: string; slotsCloseAt: string }): {
  add: Date;
  lastCall: Date;
  tomorrow: Date;
} {
  const lastDay = deadlineDay(showcase.slotsCloseAt);
  if (!lastDay) throw new Error("The showcase has no closing date.");
  const showDay = new Date(showcase.startsAt).toLocaleDateString("en-CA", { timeZone: ZONE });
  return {
    add: easternMorning(shiftDay(lastDay, -10)),
    lastCall: easternMorning(shiftDay(lastDay, -2)),
    tomorrow: easternMorning(shiftDay(showDay, -1)),
  };
}

/** The one email this person is due, or null. Never more than one at a time. */
export function dueMail(params: {
  now: Date;
  showcase: { startsAt: string; slotsCloseAt: string };
  /** What this person has been sent, and when. */
  sent: Partial<Record<MailKind, Date>>;
  schoolHasFinished: boolean;
}): MailKind | null {
  const { now, showcase, sent, schoolHasFinished } = params;
  if (now >= new Date(showcase.startsAt)) return null;
  if (!sent.calendar) return "calendar";

  const schedule = mailSchedule(showcase);
  const last = Math.max(...Object.values(sent).map((d) => d.getTime()));
  const since = now.getTime() - last;

  if (now >= schedule.tomorrow) return !sent.tomorrow && since >= GAP ? "tomorrow" : null;
  if (schoolHasFinished || now >= new Date(showcase.slotsCloseAt)) return null;
  if (now >= schedule.lastCall) return !sent.last_call && since >= GAP ? "last_call" : null;
  if (now >= schedule.add) return !sent.add && since >= ADD_GAP ? "add" : null;
  return null;
}
