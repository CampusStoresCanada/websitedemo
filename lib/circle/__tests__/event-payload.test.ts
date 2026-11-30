/**
 * The shape of what we send Circle when an event is published.
 *
 * ⛔ THIS IS THE TEST THAT WAS MISSING, and its absence cost eight months. The
 * payload was flat — name, starts_at and location_type at the top level — and
 * carried no `status`. Circle requires `status` and takes the scheduling and
 * location fields inside `event_setting_attributes`, so every push 422'd.
 *
 * Nothing caught it: `pushEventToCircle` is called fire-and-forget with a
 * `.catch(console.error)`, so the admin screen said "published" while the
 * event never reached Circle. Measured 2026-11-30 — of 65 events, the 51 that
 * carried a Circle id ALL had `circle_origin: true`. Every one had been pulled
 * from Circle. Not one website event had ever been pushed to it.
 *
 * So these tests pin the envelope, not the behaviour around it. A shape is
 * exactly the kind of thing that is obviously right while being wrong.
 */

import { describe, it, expect } from "vitest";
import {
  buildCirclePayload,
  mayPushToCircle,
  type WebsiteEventForCircle,
} from "@/lib/circle/event-sync";

const SPACE = 1547287;

const virtual: WebsiteEventForCircle = {
  title: "Campus Stores Canada Annual General Meeting — 2027",
  description: "The 2027 AGM.",
  starts_at: "2027-01-21 17:00:00",
  ends_at: "2027-01-21 19:00:00",
  location: "",
  is_virtual: true,
  virtual_link: "https://meet.google.com/abc-defg-hij",
};

describe("buildCirclePayload — the envelope Circle requires", () => {
  it("⛔ always sends a status, which the old payload never did", () => {
    expect(buildCirclePayload(virtual, SPACE).status).toBe("published");
  });

  it("⛔ puts scheduling and location INSIDE event_setting_attributes", () => {
    const p = buildCirclePayload(virtual, SPACE);

    // The fields Circle wants nested are nested...
    expect(p.event_setting_attributes?.starts_at).toBe("2027-01-21T17:00:00Z");
    expect(p.event_setting_attributes?.location_type).toBe("virtual");
    expect(p.event_setting_attributes?.virtual_location_url).toBe(
      "https://meet.google.com/abc-defg-hij"
    );

    // ...and NOT also at the top level, where they used to be and were ignored.
    expect(p).not.toHaveProperty("starts_at");
    expect(p).not.toHaveProperty("location_type");
    expect(p).not.toHaveProperty("virtual_location_url");
  });

  it("⛔ sends a DURATION, because Circle has no end time", () => {
    const p = buildCirclePayload(virtual, SPACE);
    expect(p.event_setting_attributes?.duration_in_seconds).toBe(2 * 60 * 60);
    expect(p).not.toHaveProperty("ends_at");
  });

  it("normalises a Supabase timestamp, which carries no Z", () => {
    // Without this the time is read as the server's local zone — on Vercel
    // that is UTC, locally it is not, so the same event lands at two times.
    expect(buildCirclePayload(virtual, SPACE).event_setting_attributes?.starts_at).toBe(
      "2027-01-21T17:00:00Z"
    );
  });

  it("leaves the duration off when the end is missing or backwards", () => {
    // Zero would render in Circle as an event that ends the moment it starts.
    for (const ends of [null, "2027-01-21 16:00:00", "2027-01-21 17:00:00"]) {
      const p = buildCirclePayload({ ...virtual, ends_at: ends }, SPACE);
      expect(p.event_setting_attributes?.duration_in_seconds).toBeUndefined();
    }
  });
});

describe("buildCirclePayload — where the meeting is", () => {
  it("wraps an in-person address as a Places result, not a bare string", () => {
    // Circle stores this verbatim and its event page reads `formatted_address`
    // out of it, so a bare string shows as no location at all.
    const p = buildCirclePayload(
      { ...virtual, is_virtual: false, location: "123 Main St, Toronto", virtual_link: null },
      SPACE
    );
    expect(p.event_setting_attributes?.location_type).toBe("in_person");
    expect(JSON.parse(p.event_setting_attributes!.in_person_location!)).toEqual({
      formatted_address: "123 Main St, Toronto",
    });
  });

  it("says 'tbd' for an in-person event with no address yet", () => {
    // Rather than in_person with nothing in it, which Circle renders as a
    // location heading above a blank.
    const p = buildCirclePayload(
      { ...virtual, is_virtual: false, location: "   ", virtual_link: null },
      SPACE
    );
    expect(p.event_setting_attributes?.location_type).toBe("tbd");
    expect(p.event_setting_attributes?.in_person_location).toBeUndefined();
  });
});

describe("buildCirclePayload — the host and the cover", () => {
  it("names the host when one is given", () => {
    const p = buildCirclePayload(virtual, SPACE, { host: "Greg McPherson" });
    expect(p.event_setting_attributes?.host).toBe("Greg McPherson");
  });

  it("leaves host off entirely when there is no holder", () => {
    // Circle then falls back to the API key's owner, which is what it did
    // before any of this — an absent field, never an empty string.
    for (const host of [null, undefined, ""]) {
      const p = buildCirclePayload(virtual, SPACE, { host });
      expect(p.event_setting_attributes).not.toHaveProperty("host");
    }
  });

  it("⛔ sends the cover image as a signed id, never a URL", () => {
    const p = buildCirclePayload(virtual, SPACE, { coverImage: "abc123signedid" });
    expect(p.cover_image).toBe("abc123signedid");
  });

  it("leaves cover_image off when there is no picture", () => {
    expect(buildCirclePayload(virtual, SPACE, { coverImage: null })).not.toHaveProperty(
      "cover_image"
    );
    expect(buildCirclePayload(virtual, SPACE)).not.toHaveProperty("cover_image");
  });
});

describe("mayPushToCircle — who is allowed out", () => {
  it("⛔ NEVER sends a board meeting to the members' events space", () => {
    // Eight of the fourteen website-made events on 2026-11-30 were `board`.
    // The old payload was malformed so none arrived; repairing it without this
    // gate would have put the board's meetings in front of every member.
    expect(mayPushToCircle("board")).toBe(false);
  });

  it("sends the audiences the members' space is for", () => {
    expect(mayPushToCircle("public")).toBe(true);
    expect(mayPushToCircle("members")).toBe(true);
    expect(mayPushToCircle("members_and_partners")).toBe(true);
  });

  it("⛔ refuses anything it has not been told about, including nothing at all", () => {
    // An allow-list, so a new audience added later is excluded until somebody
    // decides it belongs. That is the safe direction for a mistake to fall.
    expect(mayPushToCircle("org_admin")).toBe(false);
    expect(mayPushToCircle("partners")).toBe(false);
    expect(mayPushToCircle("some_audience_invented_next_year")).toBe(false);
    expect(mayPushToCircle(null)).toBe(false);
    expect(mayPushToCircle(undefined)).toBe(false);
  });
});

describe("the push does not start sending mail", () => {
  it("⛔ turns OFF Circle's publish email, which defaults to on", () => {
    // Publishing on the website has never emailed a member. It must not start
    // because a push that was broken got fixed.
    expect(buildCirclePayload(virtual, SPACE).event_setting_attributes?.send_publish_email).toBe(
      false
    );
  });
});
