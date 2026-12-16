/**
 * Seat rules → calendar invitations. What these pin:
 *   - each address is invited once per rule, ever, read from the rule's own
 *     audit rows, so somebody taken off the entry by hand stays off
 *   - nobody new is invited once the event has started
 *   - the entry is made from the event's own link, never a minted Meet
 *   - the address chosen is the one the conference emails go to
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const createCalendarEventWithMeet = vi.fn();
const inviteToCalendarEvent = vi.fn();
const logAuditEvent = vi.fn();
const loadHardBouncedEmails = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/google/calendar", () => ({
  createCalendarEventWithMeet: (...a: unknown[]) => createCalendarEventWithMeet(...a),
  inviteToCalendarEvent: (...a: unknown[]) => inviteToCalendarEvent(...a),
}));
vi.mock("@/lib/ops/audit", () => ({ logAuditEvent: (...a: unknown[]) => logAuditEvent(...a) }));
vi.mock("@/lib/comms/suppressions", () => ({
  loadHardBouncedEmails: (...a: unknown[]) => loadHardBouncedEmails(...a),
}));

import { inviteAddress, syncCalendarGuests, CALENDAR_INVITED_ACTION } from "../calendar-guests";
import { qualifyingSeats, ruleDestination, validateRuleInput, type SpaceRuleRow } from "@/lib/circle/space-rules";
import type { SeatHolding } from "@/lib/conference/seats";

const EVENT = {
  id: "e1",
  title: "Logistics and Checklists",
  status: "draft",
  starts_at: "2027-01-07T17:00:00",
  ends_at: "2027-01-07T18:00:00",
  is_virtual: true,
  virtual_link: "https://meet.google.com/qko-uvpx-ncu",
  location: "Online (Google Meet)",
  google_event_id: "g1" as string | null,
};
const BEFORE = new Date("2026-12-16T18:00:00Z");
const RULE = { id: "r1", label: "Logistics and Checklists" };

function stubDb(opts: { event?: typeof EVENT | null; ledger?: string[][]; ledgerError?: string }) {
  const eventUpdates: Record<string, unknown>[] = [];
  const db = {
    from(table: string) {
      if (table === "events") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: () => Promise.resolve({ data: opts.event ?? null, error: null }) }),
          }),
          update: (payload: Record<string, unknown>) => {
            eventUpdates.push(payload);
            return {
              eq: () => ({ is: () => ({ select: () => Promise.resolve({ data: [{ id: "e1" }], error: null }) }) }),
            };
          },
        };
      }
      if (table === "audit_log") {
        const res = Promise.resolve(
          opts.ledgerError
            ? { data: null, error: { message: opts.ledgerError } }
            : { data: (opts.ledger ?? []).map((emails) => ({ details: { emails } })), error: null }
        );
        return { select: () => ({ eq: () => ({ eq: () => ({ eq: () => res }) }) }) };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return { db: db as never, eventUpdates };
}

const PEOPLE = { invitees: ["a@vendor.com", "b@vendor.com"], holders: 3, leftOut: 1 };

beforeEach(() => {
  createCalendarEventWithMeet.mockReset();
  inviteToCalendarEvent.mockReset();
  logAuditEvent.mockReset();
  loadHardBouncedEmails.mockReset();
  inviteToCalendarEvent.mockImplementation(async (_g: string, emails: string[]) => ({
    ok: true,
    invited: emails,
    alreadyGuests: [],
    guestCount: 10 + emails.length,
  }));
});

describe("syncCalendarGuests", () => {
  it("invites only people this rule has never invited, and records them", async () => {
    const { db } = stubDb({ event: EVENT, ledger: [["a@vendor.com"]] });
    const { lastRun } = await syncCalendarGuests(db, RULE, "e1", PEOPLE, BEFORE);

    expect(inviteToCalendarEvent).toHaveBeenCalledWith("g1", ["b@vendor.com"]);
    expect(logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: CALENDAR_INVITED_ACTION,
        entityType: "circle_space_rule",
        entityId: "r1",
        details: expect.objectContaining({ emails: ["b@vendor.com"] }),
      })
    );
    expect(lastRun).toEqual({ holders: 3, inSpace: 11, queuedAdds: 1, leftOut: 1 });
  });

  it("invites nobody new once the event has started", async () => {
    const { db } = stubDb({ event: EVENT });
    const { lastRun } = await syncCalendarGuests(db, RULE, "e1", PEOPLE, new Date("2027-01-07T17:00:00Z"));
    expect(inviteToCalendarEvent).not.toHaveBeenCalled();
    expect(lastRun.error).toMatch(/has started/);
  });

  it("an unreadable ledger stops the run rather than re-inviting everyone", async () => {
    const { db } = stubDb({ event: EVENT, ledgerError: "timeout" });
    const { lastRun } = await syncCalendarGuests(db, RULE, "e1", PEOPLE, BEFORE);
    expect(inviteToCalendarEvent).not.toHaveBeenCalled();
    expect(lastRun.error).toMatch(/timeout/);
  });

  it("makes the entry from the event's own link, and saves it on the event", async () => {
    createCalendarEventWithMeet.mockResolvedValue({ ok: true, meetLink: EVENT.virtual_link, googleEventId: "new-g" });
    const { db, eventUpdates } = stubDb({ event: { ...EVENT, google_event_id: null } });
    await syncCalendarGuests(db, RULE, "e1", PEOPLE, BEFORE);

    expect(createCalendarEventWithMeet).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "e1",
        joinLink: "https://meet.google.com/qko-uvpx-ncu",
        mintMeet: false,
        // Stored without a zone; read as UTC, not as the server's local time.
        startsAt: "2027-01-07T17:00:00.000Z",
      })
    );
    expect(eventUpdates).toEqual([{ google_event_id: "new-g" }]);
    expect(inviteToCalendarEvent).toHaveBeenCalledWith("new-g", PEOPLE.invitees);
  });

  it("will not make an entry for an online event with no link", async () => {
    const { db } = stubDb({ event: { ...EVENT, google_event_id: null, virtual_link: null as never } });
    const { lastRun } = await syncCalendarGuests(db, RULE, "e1", PEOPLE, BEFORE);
    expect(createCalendarEventWithMeet).not.toHaveBeenCalled();
    expect(lastRun.error).toMatch(/no join link/);
  });

  it("says so when the invitations went but the record of them did not", async () => {
    logAuditEvent.mockRejectedValue(new Error("insert failed"));
    const { db } = stubDb({ event: EVENT });
    const { lastRun } = await syncCalendarGuests(db, RULE, "e1", PEOPLE, BEFORE);
    expect(lastRun.error).toMatch(/invited 2, but could not record who/);
  });
});

describe("inviteAddress", () => {
  const base = { contactEmail: null, workEmail: null, email: null, orgIsTest: false };
  it("prefers the conference address, then work, then contact", () => {
    expect(inviteAddress({ ...base, contactEmail: "Conf@X.com", workEmail: "w@x.com", email: "c@x.com" })).toEqual({
      email: "conf@x.com",
    });
    expect(inviteAddress({ ...base, workEmail: "w@x.com", email: "c@x.com" })).toEqual({ email: "w@x.com" });
    expect(inviteAddress({ ...base, email: "c@x.com" })).toEqual({ email: "c@x.com" });
  });
  it("leaves out staff, placeholders, test companies and people with no address", () => {
    expect(inviteAddress(base)).toEqual({ reason: "no address" });
    expect(inviteAddress({ ...base, email: "carolyn@campusstores.ca" })).toEqual({ reason: "CSC address" });
    expect(inviteAddress({ ...base, email: "placeholder+1@vendor.com" })).toEqual({ reason: "placeholder address" });
    expect(inviteAddress({ ...base, email: "a@vendor.com", orgIsTest: true })).toEqual({ reason: "test company" });
  });
});

describe("calendar rules", () => {
  const input = {
    spaceId: null,
    label: "Logistics and Checklists",
    kind: "conference_passes",
    destination: "calendar_event",
    eventId: "e1",
    conferenceId: "c1",
    passEntityIds: ["p1"],
  };

  it("saves the event and no space", () => {
    const res = validateRuleInput(input);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.row).toMatchObject({ destination: "calendar_event", event_id: "e1", space_id: null });
    }
  });

  it("needs an event", () => {
    expect(validateRuleInput({ ...input, eventId: null })).toEqual({ ok: false, error: "Pick an event." });
  });

  it("only sends invitations to pass holders", () => {
    const res = validateRuleInput({ ...input, kind: "survey_answer", surveyField: "pos_system", surveyValue: "X" });
    expect(res.ok).toBe(false);
  });

  it("a circle rule saves no event", () => {
    const res = validateRuleInput({ ...input, destination: "circle_space", spaceId: 2224908 });
    expect(res.ok && res.row.event_id).toBe(null);
  });

  it("reads the destination back", () => {
    const row = { destination: "calendar_event", event_id: "e1", space_id: null } as SpaceRuleRow;
    expect(ruleDestination(row)).toEqual({ kind: "calendar_event", eventId: "e1" });
    expect(ruleDestination({ ...row, event_id: null })).toBe("no event set");
  });
});

describe("qualifyingSeats", () => {
  const seat = (over: Partial<SeatHolding>): SeatHolding =>
    ({ entityKind: "registration", entityId: "p1", holderPersonId: "person", ...over }) as SeatHolding;

  it("keeps assigned registration seats on the rule's passes", () => {
    const seats = [
      seat({}),
      seat({ entityId: "p2" }),
      seat({ holderPersonId: null }),
      seat({ entityKind: "event" }),
    ];
    expect(qualifyingSeats(seats, { passEntityIds: ["p1"] })).toHaveLength(1);
    expect(qualifyingSeats(seats, { passEntityIds: null })).toHaveLength(2);
  });
});
