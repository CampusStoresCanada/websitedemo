/**
 * What the site sends Google when it makes, fills and moves a calendar entry.
 *
 * ⛔ The traps pinned here, each of which works fine with one guest and goes
 * wrong with a hundred:
 *   - a guest list everyone can read (exhibitors seeing competitors' contacts)
 *   - invitations written in as already accepted
 *   - a fresh Meet minted over a link that was already handed out
 *   - a patch that drops the guests already on the entry
 *   - the site moving, re-guesting or deleting a calendar entry it did not
 *     make (the board's meetings are Greg's)
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.hoisted(() => {
  process.env.GOOGLE_CALENDAR_ID = "events@campusstores.ca";
  process.env.GOOGLE_WORKSPACE_SA_EMAIL = "site@project.iam.gserviceaccount.com";
  process.env.GOOGLE_WORKSPACE_SA_PRIVATE_KEY = "key";
  process.env.GOOGLE_WORKSPACE_ADMIN_EMAIL = "Admin@CampusStores.ca";
});

const insert = vi.fn();
const get = vi.fn();
const patch = vi.fn();
const del = vi.fn();
const jwt: { subject: string; scopes: string[] }[] = [];

vi.mock("googleapis", () => ({
  google: {
    auth: {
      JWT: class {
        constructor(readonly opts: { subject: string; scopes: string[] }) {
          jwt.push(opts);
        }
      },
    },
    calendar: () => ({ events: { insert, get, patch, delete: del } }),
  },
}));

import {
  addAttendeeToCalendarEvent,
  calendarOrganizer,
  createCalendarEventWithMeet,
  deleteCalendarEvent,
  inviteToCalendarEvent,
  updateCalendarEntry,
} from "../calendar";

beforeEach(() => {
  insert.mockReset();
  get.mockReset();
  patch.mockReset();
  del.mockReset();
});

/** An entry this site made, as Google hands it back. */
const OURS = { extendedProperties: { private: { cscEventId: "8a2a41fd-7112-40f5-a23c-f9ad8cdd077f" } } };

const BASE = {
  eventId: "8a2a41fd-7112-40f5-a23c-f9ad8cdd077f",
  title: "Logistics and Checklists",
  startsAt: "2027-01-07T17:00:00.000Z",
  endsAt: "2027-01-07T18:00:00.000Z",
};

describe("createCalendarEventWithMeet", () => {
  it("carries the event's own link instead of minting a Meet", async () => {
    insert.mockResolvedValue({ data: { id: "g1" } });
    const res = await createCalendarEventWithMeet({ ...BASE, joinLink: "https://meet.google.com/qko-uvpx-ncu" });

    expect(res).toEqual({ ok: true, meetLink: "https://meet.google.com/qko-uvpx-ncu", googleEventId: "g1" });
    const call = insert.mock.calls[0][0];
    expect(call.conferenceDataVersion).toBe(0);
    expect(call.requestBody.conferenceData).toBeUndefined();
    expect(call.requestBody.location).toBe("https://meet.google.com/qko-uvpx-ncu");
  });

  it("hides the guest list and marks the entry as the site's, on every kind of entry", async () => {
    insert.mockResolvedValue({
      data: { id: "g2", conferenceData: { entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/new" }] } },
    });
    await createCalendarEventWithMeet(BASE);
    insert.mockResolvedValue({ data: { id: "g3" } });
    await createCalendarEventWithMeet({ ...BASE, joinLink: "https://meet.google.com/x" });
    await createCalendarEventWithMeet({ ...BASE, mintMeet: false, location: "Toronto" });

    for (const [call] of insert.mock.calls) {
      expect(call.requestBody.guestsCanSeeOtherGuests).toBe(false);
      expect(call.requestBody.guestsCanInviteOthers).toBe(false);
      expect(call.requestBody.extendedProperties.private.cscEventId).toBe(BASE.eventId);
    }
  });

  it("still mints a Meet when the event has no link and nobody says otherwise", async () => {
    insert.mockResolvedValue({
      data: { id: "g4", conferenceData: { entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/new" }] } },
    });
    const res = await createCalendarEventWithMeet(BASE);
    expect(res).toEqual({ ok: true, meetLink: "https://meet.google.com/new", googleEventId: "g4" });
    expect(insert.mock.calls[0][0].conferenceDataVersion).toBe(1);
    expect(insert.mock.calls[0][0].requestBody.conferenceData.createRequest.requestId).toBe(`csc-event-${BASE.eventId}`);
  });

  it("an in-person entry carries the venue and needs no link", async () => {
    insert.mockResolvedValue({ data: { id: "g5" } });
    const res = await createCalendarEventWithMeet({ ...BASE, mintMeet: false, location: "Metro Toronto Convention Centre" });
    expect(res.ok).toBe(true);
    expect(insert.mock.calls[0][0].requestBody.location).toBe("Metro Toronto Convention Centre");
    expect(insert.mock.calls[0][0].requestBody.conferenceData).toBeUndefined();
  });
});

describe("inviteToCalendarEvent", () => {
  it("adds new people as unanswered, keeps everyone already there, and emails all", async () => {
    get.mockResolvedValue({
      data: {
        ...OURS,
        attendees: [
          { email: "Host@CampusStores.ca", responseStatus: "accepted" },
          { email: "gone@x.com", responseStatus: "declined" },
        ],
      },
    });
    patch.mockResolvedValue({ data: {} });

    const res = await inviteToCalendarEvent("g1", ["host@campusstores.ca", " New@Vendor.com ", "new@vendor.com", "gone@x.com"]);

    expect(res).toEqual({
      ok: true,
      invited: ["new@vendor.com"],
      alreadyGuests: ["host@campusstores.ca", "gone@x.com"],
      guestCount: 3,
    });
    const call = patch.mock.calls[0][0];
    expect(call.sendUpdates).toBe("all");
    expect(call.requestBody.attendees).toEqual([
      { email: "Host@CampusStores.ca", responseStatus: "accepted" },
      // A decline is theirs to keep: never re-asked.
      { email: "gone@x.com", responseStatus: "declined" },
      { email: "new@vendor.com", responseStatus: "needsAction" },
    ]);
    expect(call.requestBody.guestsCanSeeOtherGuests).toBe(false);
  });

  it("writes nothing when everyone is already on the entry", async () => {
    get.mockResolvedValue({ data: { ...OURS, attendees: [{ email: "a@x.com" }] } });
    const res = await inviteToCalendarEvent("g1", ["A@x.com"]);
    expect(res).toEqual({ ok: true, invited: [], alreadyGuests: ["a@x.com"], guestCount: 1 });
    expect(patch).not.toHaveBeenCalled();
  });

  it("leaves alone an entry the site did not make", async () => {
    get.mockResolvedValue({ data: { attendees: [] } });
    expect(await inviteToCalendarEvent("board-meeting", ["a@x.com"])).toEqual({
      ok: false,
      error: "not a calendar entry this site made",
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it("reports Google's refusal instead of throwing", async () => {
    get.mockRejectedValue(new Error("Not Found"));
    expect(await inviteToCalendarEvent("g1", ["a@x.com"])).toEqual({ ok: false, error: "Not Found" });
  });
});

describe("updateCalendarEntry", () => {
  it("leaves alone an entry the site did not make", async () => {
    get.mockResolvedValue({ data: { extendedProperties: { private: {} } } });
    const res = await updateCalendarEntry("board-meeting", "e1", { title: "Board", startsAt: BASE.startsAt });
    expect(res.ok).toBe(false);
    expect(patch).not.toHaveBeenCalled();
  });

  it("moves the site's own entry and tells every guest", async () => {
    get.mockResolvedValue({ data: { extendedProperties: { private: { cscEventId: BASE.eventId } } } });
    patch.mockResolvedValue({ data: {} });
    await updateCalendarEntry("g1", BASE.eventId, {
      title: BASE.title,
      startsAt: "2027-01-08T17:00:00.000Z",
      endsAt: "2027-01-08T18:00:00.000Z",
      joinLink: "https://meet.google.com/qko-uvpx-ncu",
    });
    const call = patch.mock.calls[0][0];
    expect(call.sendUpdates).toBe("all");
    expect(call.requestBody.start).toEqual({ dateTime: "2027-01-08T17:00:00.000Z" });
    // No Meet of its own, so the entry follows the event's link.
    expect(call.requestBody.location).toBe("https://meet.google.com/qko-uvpx-ncu");
  });

  it("does not overwrite a minted Meet's entry with a location", async () => {
    get.mockResolvedValue({
      data: { conferenceData: { conferenceId: "abc" }, extendedProperties: { private: { cscEventId: "e1" } } },
    });
    patch.mockResolvedValue({ data: {} });
    await updateCalendarEntry("g1", "e1", { title: "T", startsAt: BASE.startsAt, joinLink: "https://meet.google.com/abc" });
    expect(patch.mock.calls[0][0].requestBody.location).toBeUndefined();
  });
});

describe("deleteCalendarEvent", () => {
  it("tells every guest, so the entry does not linger on their calendars", async () => {
    get.mockResolvedValue({ data: OURS });
    del.mockResolvedValue({});
    await deleteCalendarEvent("g1");
    expect(del.mock.calls[0][0]).toEqual({ calendarId: "events@campusstores.ca", eventId: "g1", sendUpdates: "all" });
  });

  it("never deletes an entry the site did not make", async () => {
    get.mockResolvedValue({ data: {} });
    expect((await deleteCalendarEvent("board-meeting")).ok).toBe(false);
    expect(del).not.toHaveBeenCalled();
  });
});

describe("addAttendeeToCalendarEvent", () => {
  it("does not add a registrant to an entry the site did not make", async () => {
    get.mockResolvedValue({ data: { attendees: [] } });
    expect((await addAttendeeToCalendarEvent("board-meeting", "a@x.com")).ok).toBe(false);
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("the Google login", () => {
  it("is the site's one login, acting as the Groups admin with only the calendar scope", async () => {
    jwt.length = 0;
    get.mockResolvedValue({ data: OURS });
    del.mockResolvedValue({});
    await deleteCalendarEvent("g1");
    expect(jwt.at(-1)).toMatchObject({
      subject: "admin@campusstores.ca",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
  });

  it("entries come from the named address when one is set", () => {
    expect(calendarOrganizer()).toBe("admin@campusstores.ca");
    process.env.GOOGLE_CALENDAR_IMPERSONATE = "Events@CampusStores.ca";
    try {
      expect(calendarOrganizer()).toBe("events@campusstores.ca");
    } finally {
      delete process.env.GOOGLE_CALENDAR_IMPERSONATE;
    }
  });
});
